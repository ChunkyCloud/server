import { setImmediate } from 'node:timers/promises';
import PQueue from 'p-queue';
import { RenderJobAsset } from '../jobs/entities/jobAsset.entity';
import { ConflictException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  In,
  IsNull,
  LessThan,
  LessThanOrEqual,
  Not,
} from 'typeorm';
import {
  AccountingService,
  CreditTransactionType,
} from '../accounting/accounting.service';
import { retryTransaction } from '../database/retryTransaction';
import { RenderJob, RenderJobStatus } from '../jobs/entities/job.entity';
import { RenderJobEventType } from '../jobs/entities/renderJobEvent.entity';
import { RenderTask, RenderTaskStatus } from '../jobs/entities/task.entity';
import { JobHistoryService } from '../jobs/jobHistory.service';
import {
  JobMergeStartedEvent,
  JobsBus,
  RenderTasksAvailableEvent,
} from '../jobs/jobs.bus';
import { JobAssetType } from '../jobs/assets';
import { StorageService } from '../storage/storage.service';
import { RenderNode } from './entities/renderNode.entity';
import { WorkerNode } from './entities/workerNode.entity';

interface RenderTaskOptions {
  availableRam?: number;
  prioritizeOwner?: boolean;
}

interface RenderTaskCandidate {
  taskId: number;
  jobId: number;
}

export class SchedulerService {
  constructor(
    private readonly jobHistory: JobHistoryService,
    private readonly storageService: StorageService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly jobsBus: JobsBus,
    private readonly accounting: AccountingService,
  ) {}

  async getAssetUrl(jobId: number, file: JobAssetType): Promise<string> {
    const assignment = await this.dataSource
      .getRepository(RenderJobAsset)
      .findOneOrFail({
        where: { jobId, role: file },
        relations: { asset: true },
      });
    const url = await this.storageService.getDownloadUrl(
      assignment.asset.storageKey,
      60 * 60, // 1 hour
      12 * 60 * 60, // 12 hours
    );
    if (!url) {
      throw new Error(`Could not get asset url for job ${jobId} asset ${file}`);
    }
    return url;
  }

  async getRenderTaskResultUploadUrls(taskId: number) {
    const task = await this.dataSource
      .getRepository(RenderTask)
      .findOneOrFail({ where: { id: taskId }, relations: { job: true } });
    return {
      image: await this.storageService.getUploadUrl(
        `jobs/${task.job.id}/results/${taskId}/tile.png`,
        60 * 60,
      ),
      dump: task.job.createDump
        ? await this.storageService.getUploadUrl(
            `jobs/${task.job.id}/results/${taskId}/tile.dump`,
            60 * 60,
          )
        : undefined,
    };
  }

  async hasRenderTaskResultsFiles(taskId: number) {
    const task = await this.dataSource
      .getRepository(RenderTask)
      .findOneOrFail({ where: { id: taskId }, relations: { job: true } });
    if (
      !(await this.storageService.checkKeyExists(
        `jobs/${task.job.id}/results/${taskId}/tile.png`,
      ))
    ) {
      return false;
    }
    if (
      task.job.createDump &&
      !(await this.storageService.checkKeyExists(
        `jobs/${task.job.id}/results/${taskId}/tile.dump`,
      ))
    ) {
      return false;
    }
    return true;
  }

  async getNextRenderTask(
    renderNode: RenderNode,
    options: RenderTaskOptions = {},
  ): Promise<RenderTask | null> {
    while (true) {
      const assigned = await this.findAssignedRenderTask(renderNode);
      if (assigned) {
        if (!(await this.resumeRenderTask(assigned, renderNode))) continue;
        return assigned;
      }

      const candidate = await this.findNextQueuedTask(renderNode, options);
      if (!candidate) return null;

      const claimed = await this.claimRenderTask(
        candidate,
        renderNode,
        options.availableRam ?? 0,
      );
      if (!claimed) {
        // Another node won or the job was cancelled. Try the current queue again.
        continue;
      }
      // Load the newly assigned task with its relations on the next iteration.
    }
  }

  // Transactions that change both a job and its tasks always lock the job first,
  // matching JobsService.abortJob. Never lock a joined job/task/node query.
  // retryTransaction restarts the entire transaction for remaining DB conflicts;
  // bus events and storage operations must stay outside its callback.
  private async lockJob(manager: EntityManager, jobId: number): Promise<void> {
    await manager.getRepository(RenderJob).findOneOrFail({
      select: { id: true },
      where: { id: jobId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private findAssignedRenderTask(renderNode: RenderNode) {
    return this.dataSource.getRepository(RenderTask).findOne({
      where: {
        assignedTo: { id: renderNode.id },
        status: In([RenderTaskStatus.Running, RenderTaskStatus.Uploading]),
      },
      relations: {
        job: { resourcePacks: { resourcePack: true }, assets: { asset: true } },
      },
      relationLoadStrategy: 'query',
    });
  }

  private async resumeRenderTask(
    task: RenderTask,
    renderNode: RenderNode,
  ): Promise<boolean> {
    return retryTransaction(() =>
      this.dataSource.transaction(async (manager) => {
        const job = await this.lockRunnableJob(manager, task.job.id);
        if (!job) return false;

        const tasks = manager.getRepository(RenderTask);
        if (task.status === RenderTaskStatus.Running) {
          // The assignment may have changed since it was loaded. The job lock
          // serializes this check with cancellation, completion and requeue.
          const stillAssigned = await tasks.exists({
            where: {
              id: task.id,
              assignedTo: { id: renderNode.id },
              status: RenderTaskStatus.Running,
            },
          });
          if (!stillAssigned) return false;
          await this.markJobAsRunning(manager, task.job.id);
          return true;
        }

        const result = await tasks.update(
          {
            id: task.id,
            assignedTo: { id: renderNode.id },
            status: RenderTaskStatus.Uploading,
          },
          { status: RenderTaskStatus.Running },
        );
        if (result.affected !== 1) return false;

        await this.jobHistory.append(manager, {
          jobId: task.job.id,
          taskId: task.id,
          node: { id: renderNode.id, type: 'renderer' },
          type: RenderJobEventType.TaskStarted,
          reason: { code: 'upload_resumed' },
        });
        await this.markJobAsRunning(manager, task.job.id);
        return true;
      }),
    );
  }

  // The caller already holds the job lock. Job and task state commit together.
  private async markJobAsRunning(
    manager: EntityManager,
    jobId: number,
  ): Promise<void> {
    const jobs = manager.getRepository(RenderJob);
    await jobs.update(
      { id: jobId, startedAt: IsNull() },
      { startedAt: new Date() },
    );
    await jobs.update(
      { id: jobId, status: RenderJobStatus.Queued },
      { status: RenderJobStatus.Running },
    );
  }

  private lockRunnableJob(
    manager: EntityManager,
    jobId: number,
    availableRam = -1,
  ) {
    return manager.getRepository(RenderJob).findOne({
      select: { id: true },
      where: {
        id: jobId,
        status: In([RenderJobStatus.Queued, RenderJobStatus.Running]),
        ...(availableRam >= 0
          ? { minimumRam: LessThanOrEqual(availableRam) }
          : {}),
      },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private findNextQueuedTask(
    renderNode: RenderNode,
    { availableRam = 0, prioritizeOwner = false }: RenderTaskOptions,
  ): Promise<RenderTaskCandidate | undefined> {
    // Find a candidate without locking the queue or its joined jobs.
    let taskQuery = this.dataSource
      .getRepository(RenderTask)
      .createQueryBuilder('task')
      .innerJoin('task.job', 'job')
      .select('task.id', 'taskId')
      .addSelect('job.id', 'jobId')
      .where('task.status = :status', { status: RenderTaskStatus.Queued })
      .andWhere('job.status IN (:...jobStatuses)', {
        jobStatuses: [RenderJobStatus.Queued, RenderJobStatus.Running],
      })
      .addSelect(
        'CAST(task.tip AS DECIMAL(65, 38)) / task.workUnits',
        'tipPerWorkUnit',
      );
    if (prioritizeOwner) {
      taskQuery = taskQuery
        .addSelect(
          'CASE WHEN job.userId = :nodeOwnerUserId THEN 0 ELSE 1 END',
          'nodeOwnerPriority',
        )
        .setParameter('nodeOwnerUserId', renderNode.user.id)
        .orderBy('nodeOwnerPriority', 'ASC');
    }
    taskQuery = taskQuery
      .addOrderBy('job.priority', 'DESC')
      .addOrderBy('tipPerWorkUnit', 'DESC')
      .addOrderBy('task.id', 'ASC')
      .limit(1);
    if (availableRam >= 0) {
      taskQuery.andWhere('job.minimumRam <= :availableRam', { availableRam });
    }
    return taskQuery.getRawOne<RenderTaskCandidate>();
  }

  private claimRenderTask(
    task: RenderTaskCandidate,
    renderNode: RenderNode,
    availableRam: number,
  ): Promise<boolean> {
    return retryTransaction(() =>
      this.dataSource.transaction(async (manager) => {
        // Recheck eligibility while locking the job, before touching the task.
        const job = await this.lockRunnableJob(
          manager,
          task.jobId,
          availableRam,
        );
        if (!job) return false;

        // Only the winner may assign the candidate; a competing request loops.
        const result = await manager.update(
          RenderTask,
          {
            id: task.taskId,
            status: RenderTaskStatus.Queued,
          },
          {
            status: RenderTaskStatus.Running,
            assignedTo: { id: renderNode.id },
            startedAt: new Date(),
          },
        );
        if (result.affected !== 1) return false;
        for (const type of [
          RenderJobEventType.TaskAssigned,
          RenderJobEventType.TaskStarted,
        ]) {
          await this.jobHistory.append(manager, {
            jobId: task.jobId,
            taskId: task.taskId,
            node: { id: renderNode.id, type: 'renderer' },
            type,
          });
        }
        await this.markJobAsRunning(manager, task.jobId);
        return true;
      }),
    );
  }

  async markRenderTaskAsUploading(
    taskId: number,
    renderNode: RenderNode,
  ): Promise<boolean> {
    const result = await this.dataSource.getRepository(RenderTask).update(
      {
        id: taskId,
        assignedTo: { id: renderNode.id },
        status: In([RenderTaskStatus.Running, RenderTaskStatus.Uploading]),
      },
      {
        status: RenderTaskStatus.Uploading,
        currentSpp: () => 'spp',
      },
    );
    return result.affected === 1;
  }

  async markRenderTaskAsCompleted(
    taskId: number,
    renderNode: RenderNode,
  ): Promise<boolean> {
    if (!(await this.hasRenderTaskResultsFiles(taskId))) {
      throw new ConflictException('Missing result files');
    }

    const outcome = await retryTransaction(() =>
      this.dataSource.transaction('READ COMMITTED', async (manager) => {
        const task = await manager.getRepository(RenderTask).findOneOrFail({
          select: { id: true, job: { id: true }, workUnits: true, tip: true },
          where: { id: taskId },
          relations: { job: true },
        });
        const jobId = task.job.id;

        await this.lockJob(manager, jobId);

        const tasks = manager.getRepository(RenderTask);
        const result = await tasks.update(
          {
            id: taskId,
            assignedTo: { id: renderNode.id },
            status: RenderTaskStatus.Uploading,
          },
          {
            status: RenderTaskStatus.Completed,
            finishedAt: new Date(),
          },
        );
        if (result.affected !== 1) {
          return { completed: false };
        }

        await this.jobHistory.append(manager, {
          jobId,
          taskId,
          node: { id: renderNode.id, type: 'renderer' },
          type: RenderJobEventType.TaskCompleted,
        });

        // Give credits to user the render node belongs to
        await this.accounting.reward(manager, renderNode.user.id, {
          amount: task.workUnits + task.tip,
          type: CreditTransactionType.RenderReward,
          taskId,
          jobId,
        });

        const mergeJobId = await this.updateJobAfterTaskCompletion(
          manager,
          jobId,
        );
        return { completed: true, mergeJobId };
      }),
    );
    if (outcome.mergeJobId !== undefined) {
      this.jobsBus.publish(new JobMergeStartedEvent(outcome.mergeJobId));
    }
    return outcome.completed;
  }

  // The caller holds the job lock in a READ COMMITTED transaction, so these
  // reads include completions committed while waiting for that lock.
  private async updateJobAfterTaskCompletion(
    manager: EntityManager,
    jobId: number,
  ): Promise<number | undefined> {
    const tasks = manager.getRepository(RenderTask);
    // Plain reads avoid the locking subqueries in UPDATE ... NOT EXISTS.
    const hasUncompletedTasks = await tasks.exists({
      where: {
        job: { id: jobId },
        status: Not(RenderTaskStatus.Completed),
      },
    });
    if (!hasUncompletedTasks) {
      const mergeResult = await manager.getRepository(RenderJob).update(
        {
          id: jobId,
          status: In([RenderJobStatus.Queued, RenderJobStatus.Running]),
        },
        { status: RenderJobStatus.MergePending },
      );
      return mergeResult.affected === 1 ? jobId : undefined;
    }

    await this.queueJobIfIdle(manager, jobId);
    return undefined;
  }

  // Completion and requeue call this while holding the job lock. Only a
  // running job can become queued; cancelled/merging/completed jobs stay put.
  private async queueJobIfIdle(
    manager: EntityManager,
    jobId: number,
  ): Promise<void> {
    const hasRunningTasks = await manager.getRepository(RenderTask).exists({
      where: {
        job: { id: jobId },
        status: In([RenderTaskStatus.Running, RenderTaskStatus.Uploading]),
      },
    });
    if (!hasRunningTasks) {
      const queuedResult = await manager
        .getRepository(RenderJob)
        .update(
          { id: jobId, status: RenderJobStatus.Running },
          { status: RenderJobStatus.Queued },
        );
      if (queuedResult.affected === 1) {
        await this.jobHistory.append(manager, {
          jobId,
          type: RenderJobEventType.JobQueued,
          reason: { code: 'waiting_for_tasks' },
        });
      }
    }
  }

  async setRenderTaskProgress(
    taskId: number,
    renderNode: RenderNode,
    spp: number,
  ): Promise<boolean> {
    const result = await this.dataSource.getRepository(RenderTask).update(
      {
        id: taskId,
        assignedTo: { id: renderNode.id },
        status: In([RenderTaskStatus.Queued, RenderTaskStatus.Running]),
      },
      {
        status: RenderTaskStatus.Running,
        currentSpp: spp,
        currentSppUpdatedAt: new Date(),
      },
    );
    return result.affected === 1;
  }

  private async requeueTasks(
    where: FindOptionsWhere<RenderTask>,
    reason: { code: string },
  ): Promise<number> {
    const count = await retryTransaction(() =>
      this.dataSource.transaction('READ COMMITTED', async (manager) => {
        const tasks = await this.lockJobsAndFindTasksToRequeue(manager, where);
        let requeued = 0;
        const requeuedJobs = new Set<number>();
        for (const task of tasks) {
          if (await this.requeueRenderTask(manager, task, where, reason)) {
            requeued++;
            requeuedJobs.add(task.job.id);
          }
        }
        for (const jobId of requeuedJobs) {
          await this.queueJobIfIdle(manager, jobId);
        }
        return requeued;
      }),
    );
    if (count > 0) this.jobsBus.publish(new RenderTasksAvailableEvent());
    return count;
  }

  private async lockJobsAndFindTasksToRequeue(
    manager: EntityManager,
    where: FindOptionsWhere<RenderTask>,
  ): Promise<RenderTask[]> {
    const candidates = await manager
      .getRepository(RenderTask)
      .createQueryBuilder('task')
      .select('task.jobId', 'jobId')
      .setFindOptions({ where })
      .distinct(true)
      .getRawMany<{ jobId: number }>();
    const jobIds = candidates.map(({ jobId }) => jobId).sort((a, b) => a - b);
    if (jobIds.length === 0) return [];

    // Lock jobs before any task. Never lock a task/job/node join: claim and
    // completion must be able to acquire the same locks in the same order.
    for (const id of jobIds) {
      await this.lockJob(manager, id);
    }
    // Re-read after waiting for job locks so completed/reassigned tasks are
    // excluded. READ COMMITTED avoids reusing the candidate read's snapshot.
    return manager.find(RenderTask, {
      where: { ...where, job: { id: In(jobIds) } },
      loadRelationIds: {
        relations: ['job', 'assignedTo'],
        disableMixedMap: true,
      },
      order: { id: 'ASC' },
    });
  }

  private async requeueRenderTask(
    manager: EntityManager,
    task: RenderTask,
    where: FindOptionsWhere<RenderTask>,
    reason: { code: string },
  ): Promise<boolean> {
    const event = {
      jobId: task.job.id,
      taskId: task.id,
      node: task.assignedTo
        ? { id: task.assignedTo.id, type: 'renderer' as const }
        : undefined,
    };
    const result = await manager.update(
      RenderTask,
      {
        id: task.id,
        status: task.status,
        assignedTo: task.assignedTo ? { id: task.assignedTo.id } : IsNull(),
        ...(where.updatedAt ? { updatedAt: where.updatedAt } : {}),
      },
      {
        status: RenderTaskStatus.Queued,
        assignedTo: null!,
        currentSpp: 0,
        startedAt: null!,
        currentSppUpdatedAt: null!,
      },
    );
    if (result.affected !== 1) return false;
    await this.jobHistory.append(manager, {
      ...event,
      type: RenderJobEventType.TaskRequeued,
      reason,
    });
    return true;
  }

  async unassignTasksOfRenderNode(renderNode: RenderNode) {
    await this.requeueTasks(
      {
        assignedTo: { id: renderNode.id },
        status: In([
          RenderTaskStatus.Queued,
          RenderTaskStatus.Running,
          RenderTaskStatus.Uploading,
        ]),
      },
      { code: 'node_shutdown' },
    );
  }

  @Interval(5 * 60 * 1000)
  async unassignStuckRenderTasks() {
    await this.requeueTasks(
      {
        status: In([RenderTaskStatus.Running, RenderTaskStatus.Uploading]),
        assignedTo: {
          lastSeenAt: LessThan(new Date(Date.now() - 5 * 60 * 1000)),
        },
      },
      { code: 'node_offline' },
    );
    await this.requeueTasks(
      {
        status: RenderTaskStatus.Uploading,
        updatedAt: LessThan(new Date(Date.now() - 15 * 60 * 1000)),
      },
      { code: 'upload_timeout' },
    );
  }

  async getNextWorkerTask(workerNode: WorkerNode): Promise<RenderJob | null> {
    // try to resume previously assigned task
    const resumed = await this.dataSource.getRepository(RenderJob).findOne({
      where: {
        assignedTo: { id: workerNode.id },
        status: RenderJobStatus.MergeRunning,
      },
      select: {
        id: true,
        width: true,
        height: true,
        spp: true,
        createDump: true,
      },
    });
    if (resumed) return resumed;

    // claim new task
    const result = await this.dataSource
      .createQueryBuilder()
      .update(RenderJob)
      .set({
        status: RenderJobStatus.MergeRunning,
        assignedTo: { id: workerNode.id },
      })
      .where({
        status: RenderJobStatus.MergePending,
      })
      .limit(1)
      .execute();
    if (result.affected === 1) {
      return this.getNextWorkerTask(workerNode);
    }

    return null;
  }

  async prepareWorkerTask(job: RenderJob): Promise<WorkerTask> {
    // Avoid the query relation loader's quadratic tile-to-relation matching.
    const tasks = await this.dataSource.getRepository(RenderTask).find({
      where: { job: { id: job.id } },
      select: {
        id: true,
        x: true,
        y: true,
        width: true,
        height: true,
        spp: true,
      },
      order: { id: 'ASC' },
    });
    return {
      type: 'merge',
      job: {
        id: job.id,
        width: job.width,
        height: job.height,
        spp: job.spp,
      },
      scene: { url: await this.getAssetUrl(job.id, JobAssetType.Scene) },
      tiles: await this.getMergeTiles(job, tasks),
    };
  }

  private async getMergeTiles(
    job: RenderJob,
    tasks: RenderTask[],
  ): Promise<WorkerTask['tiles']> {
    const queue = new PQueue({ concurrency: 32 });
    // Keep URL signing bounded while preserving the original tile order.
    try {
      return await queue.addAll(
        tasks.map((task) => async () => {
          try {
            // Signing/cache hits can complete entirely in microtasks. Yield to
            // socket I/O and timers so large jobs cannot starve the server.
            await setImmediate();
            return {
              x: task.x,
              y: task.y,
              width: task.width,
              height: task.height,
              spp: task.spp,
              image: {
                url: await this.storageService.getDownloadUrl(
                  `jobs/${job.id}/results/${task.id}/tile.png`,
                  60 * 60, // 1 hour
                  4 * 60 * 60, // 4 hours
                ),
              },
              dump: job.createDump
                ? {
                    url: await this.storageService.getDownloadUrl(
                      `jobs/${job.id}/results/${task.id}/tile.dump`,
                      60 * 60, // 1 hour
                      4 * 60 * 60, // 4 hours
                    ),
                  }
                : undefined,
            };
          } catch (error) {
            queue.pause();
            throw error;
          }
        }),
      );
    } finally {
      queue.clear();
    }
  }

  async checkIfMergeWorkerTaskActive(
    jobId: number,
    workerNode: WorkerNode,
  ): Promise<boolean> {
    return this.dataSource.getRepository(RenderJob).exists({
      where: {
        id: jobId,
        assignedTo: { id: workerNode.id },
        status: RenderJobStatus.MergeRunning,
      },
    });
  }

  async getMergeResultUploadUrls(jobId: number) {
    const job = await this.dataSource
      .getRepository(RenderJob)
      .findOneOrFail({ where: { id: jobId } });
    return {
      image: await this.storageService.getUploadUrl(
        `jobs/${job.id}/result.png`,
        60 * 60,
      ),
      thumbnailImage: await this.storageService.getUploadUrl(
        `jobs/${job.id}/result_thumbnail.jpg`,
        60 * 60,
      ),
      dump: job.createDump
        ? await this.storageService.getUploadUrl(
            `jobs/${job.id}/result.dump`,
            60 * 60,
          )
        : undefined,
    };
  }

  async markMergeTaskAsCompleted(
    jobId: number,
    workerNode: WorkerNode,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        RenderJob,
        {
          id: jobId,
          status: RenderJobStatus.MergeRunning,
          assignedTo: { id: workerNode.id },
        },
        { status: RenderJobStatus.Completed, finishedAt: new Date() },
      );
      if (result.affected !== 1) return false;
      await this.jobHistory.append(manager, {
        jobId,
        type: RenderJobEventType.JobCompleted,
        node: { id: workerNode.id, type: 'worker' },
      });
      return true;
    });
  }
}

interface WorkerTask {
  type: 'merge';
  job: {
    id: number;
    width: number;
    height: number;
    spp: number;
  };
  tiles: Array<{
    x: number;
    y: number;
    width: number;
    height: number;
    spp: number;
    image: { url: string };
    dump?: { url: string };
  }>;
  scene: { url: string };
}
