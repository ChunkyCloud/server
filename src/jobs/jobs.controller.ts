import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
} from '@nestjs/swagger';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import {
  Brackets,
  DataSource,
  In,
  QueryDeepPartialEntity,
  Repository,
} from 'typeorm';
import {
  AccountingService,
  CreditTransactionType,
} from '../accounting/accounting.service';
import {
  calculateWorkUnits,
  estimateTop10PercentTipPerTask,
  getTileSize,
  getTileRanges,
} from '../accounting/workUnits';
import { SchedulerService } from '../nodes/scheduler.service';
import { StorageService } from '../storage/storage.service';
import { CurrentUserId, OptionalAuth } from '../users/auth.guard';
import {
  JobAssetType,
  getAssetFilename,
  getSkyboxAssetKey,
  skyboxFaces,
} from './assets';
import { CreateJobDto, JobAssetsDto } from './dto/createJob.dto';
import { CreateJobResponse } from './dto/createJobResponse.dto';
import {
  EstimateJobCostDto,
  EstimateJobCostResponse,
} from './dto/estimateJobCost.dto';
import { TileResponse } from './dto/jobTilesResponse.dto';
import { UrlResponse } from './dto/urlResponse.dto';
import { Asset } from './entities/asset.entity';
import {
  RenderJob,
  RenderJobStatus,
  RenderJobVisibility,
} from './entities/job.entity';
import { RenderJobAsset } from './entities/jobAsset.entity';
import { RenderJobEventType } from './entities/renderJobEvent.entity';
import { RenderJobResourcePack } from './entities/resourcePack.entity';
import { RenderTask, RenderTaskStatus } from './entities/task.entity';
import { JobHistoryService } from './jobHistory.service';
import { JobStartedEvent, JobsBus } from './jobs.bus';
import { JobsService } from './jobs.service';
import { JobsQueryDto } from './dto/jobsQuery.dto';
import { TASK_PROGRESS_SQL } from './taskProgress';
import {
  UserJobItem,
  UserJobsResponse,
} from '../users/dto/userJobsResponse.dto';
import { UserJob } from '../users/dto/userJobResponse.dto';

@Controller('jobs')
export class JobsController {
  constructor(
    private readonly jobHistory: JobHistoryService,
    @InjectRepository(RenderJob)
    private readonly jobs: Repository<RenderJob>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    private readonly schedulerService: SchedulerService,
    private readonly jobsBus: JobsBus,
    private readonly accounting: AccountingService,
    private readonly jobsService: JobsService,
  ) {}

  @OptionalAuth()
  @ApiOperation({
    summary: 'Get render jobs',
    description:
      "Returns public jobs and, when authenticated, the current user's private jobs. Use createdBy to filter by creator ID.",
    security: [{}, { 'access-token': [] }],
  })
  @ApiResponse({ status: HttpStatus.OK, type: UserJobsResponse })
  @Get()
  async getJobs(
    @Query(
      new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
        forbidNonWhitelisted: true,
      }),
    )
    query: JobsQueryDto,
    @CurrentUserId() userId: number | undefined,
  ): Promise<UserJobsResponse> {
    const page = query.page;
    const limit = query.limit;
    const filters = {
      status: query.status ? In(query.status) : undefined,
      ...(query.createdBy === undefined
        ? {}
        : { user: { id: query.createdBy } }),
    };
    const [jobs, totalCount] = await this.dataSource
      .getRepository(RenderJob)
      .createQueryBuilder('job')
      .setFindOptions({
        where: filters,
        order: {
          [query.sort]: query.order,
        },
        relations: { user: true },
        skip: (page - 1) * limit,
        take: limit,
      })
      .andWhere(
        new Brackets((qb) => {
          qb.where('job.visibility = :publicVisibility', {
            publicVisibility: RenderJobVisibility.Public,
          });
          if (userId !== undefined) {
            qb.orWhere('job.user = :currentUserId', {
              currentUserId: userId,
            });
          }
        }),
      )
      .getManyAndCount();

    const progressJobIds = jobs
      .filter((job) => job.status !== RenderJobStatus.Completed)
      .map((job) => job.id);
    const progressRows = progressJobIds.length
      ? await this.dataSource
          .getRepository(RenderTask)
          .createQueryBuilder('task')
          .select('task.job', 'jobId')
          .addSelect(TASK_PROGRESS_SQL, 'progress')
          .where('task.job IN (:...jobIds)', { jobIds: progressJobIds })
          .setParameter('completedStatus', RenderTaskStatus.Completed)
          .groupBy('task.job')
          .getRawMany<{ jobId: number; progress: string | number }>()
      : [];
    const progressByJob = new Map(
      progressRows.map((row) => [Number(row.jobId), Number(row.progress)]),
    );
    return {
      data: await Promise.all(
        jobs.map(
          async (job) =>
            ({
              id: job.id,
              status: job.status,
              progress:
                job.status === RenderJobStatus.Completed
                  ? 1
                  : (progressByJob.get(job.id) ?? 0),
              spp: job.spp,
              width: job.width,
              height: job.height,
              hasEmitterGrid: job.hasEmitterGrid ?? false,
              createDump: job.createDump,
              skyMode: job.skyMode,
              minimumRam: job.minimumRam,
              createdAt: job.createdAt,
              createdBy: {
                id: job.user.id,
                displayName: job.user.displayName,
                avatarUrl: job.user.avatarUrl,
              },
              expiresAt: job.expiresAt,
              startedAt: job.startedAt,
              finishedAt: job.finishedAt,
              abortedAt: job.abortedAt,
              thumbnailUrl:
                job.status === RenderJobStatus.Completed
                  ? await this.storageService.getDownloadUrl(
                      `jobs/${job.id}/result_thumbnail.jpg`,
                      60 * 60, // 1 hour
                      24 * 60 * 60, // 24 hours
                    )
                  : undefined,
              visibility: job.visibility,
            }) satisfies UserJobItem,
        ),
      ),
      extra: {
        page: {
          page,
          size: limit,
        },
        totalCount,
      },
    };
  }

  @Get(':id')
  @OptionalAuth()
  @ApiOperation({
    summary: 'Get a render job',
    description:
      'Public jobs are accessible without authentication. Private jobs are accessible only to their owner.',
    security: [{}, { 'access-token': [] }],
  })
  @ApiBearerAuth('access-token')
  @ApiResponse({
    status: HttpStatus.OK,
    type: UserJob,
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'The job does not exist or the user cannot access it',
  })
  async getJob(
    @CurrentUserId() userId: number | undefined,
    @Param('id') id: number,
  ): Promise<UserJob> {
    const job = await this.dataSource.getRepository(RenderJob).findOne({
      where: [
        { id, visibility: RenderJobVisibility.Public },
        ...(userId === undefined ? [] : [{ id, user: { id: userId } }]),
      ],
      relations: { user: true },
    });
    if (!job) {
      throw new NotFoundException();
    }
    const stats = await this.dataSource
      .getRepository(RenderTask)
      .createQueryBuilder('task')
      .leftJoin('task.assignedTo', 'node', 'task.status = :runningStatus')
      .select(TASK_PROGRESS_SQL, 'progress')
      .addSelect(
        'SUM(CASE WHEN task.status = :runningStatus THEN 1 ELSE 0 END)',
        'runningTasksCount',
      )
      .addSelect('SUM(node.currentSps)', 'samplesPerSecond')
      .where('task.job = :jobId', { jobId: job.id })
      .setParameters({
        completedStatus: RenderTaskStatus.Completed,
        runningStatus: RenderTaskStatus.Running,
      })
      .getRawOne<{
        progress: string | number | null;
        runningTasksCount: string | number | null;
        samplesPerSecond: string | number | null;
      }>();
    return {
      id: job.id,
      status: job.status,
      progress:
        job.status === RenderJobStatus.Completed
          ? 1
          : Number(stats?.progress ?? 0),
      samplesPerSecond: Number(stats?.samplesPerSecond ?? 0),
      runningTasksCount: Number(stats?.runningTasksCount ?? 0),
      spp: job.spp,
      width: job.width,
      height: job.height,
      hasEmitterGrid: job.hasEmitterGrid ?? false,
      createDump: job.createDump,
      skyMode: job.skyMode,
      minimumRam: job.minimumRam,
      createdAt: job.createdAt,
      createdBy: {
        id: job.user.id,
        displayName: job.user.displayName,
        avatarUrl: job.user.avatarUrl,
      },
      expiresAt: job.expiresAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      abortedAt: job.abortedAt,
      thumbnailUrl:
        job.status === RenderJobStatus.Completed
          ? await this.storageService.getDownloadUrl(
              `jobs/${job.id}/result_thumbnail.jpg`,
              60 * 60, // 1 hour
              24 * 60 * 60, // 24 hours
            )
          : undefined,
      visibility: job.visibility,
    };
  }

  @Post('cost-estimate')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Estimate render job cost without creating a job',
    description:
      'Uses width × height × SPP. Ray depth is not currently included.',
  })
  @ApiResponse({ status: HttpStatus.OK, type: EstimateJobCostResponse })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: 'Invalid dimensions, SPP or work unit overflow',
  })
  async estimateJobCost(
    @Body() data: EstimateJobCostDto,
  ): Promise<EstimateJobCostResponse> {
    const workUnits = calculateWorkUnits(data.width, data.height, data.spp);
    const { tileSize, maxSppPerTask, tasksCount } = getTileSize(data);
    const maxWorkUnitsPerTask = calculateWorkUnits(
      Math.min(tileSize, data.width),
      Math.min(tileSize, data.height),
      maxSppPerTask,
    );
    const recommendedTipPerTask = await estimateTop10PercentTipPerTask(
      maxWorkUnitsPerTask,
      this.dataSource.getRepository(RenderTask),
    );
    return {
      workUnits: workUnits.toString(),
      recommendedTipPerTask: recommendedTipPerTask.toString(),
      tasksCount,
    };
  }

  @ApiOperation({ summary: 'Create a render job' })
  @ApiBearerAuth('access-token')
  @ApiResponse({
    status: HttpStatus.CREATED,
    description: 'The job was created and scene files can now be uploaded',
    type: CreateJobResponse,
  })
  @Post()
  async createJob(
    @Body() data: CreateJobDto,
    @CurrentUserId() userId: number,
  ): Promise<CreateJobResponse> {
    const assets: JobAssetsDto = data.assets ?? {};
    const job = await this.dataSource.transaction(async (manager) => {
      const createAsset = async (type: JobAssetType, fileType?: string) => {
        const asset = await manager.save(
          Asset,
          manager.create(Asset, {
            type,
            filename: getAssetFilename(type, fileType),
            storageKey: `assets/${randomUUID()}_${getAssetFilename(type, fileType)}`,
            user: { id: userId },
          }),
        );
        return manager.create(RenderJobAsset, {
          role: type,
          assetId: asset.id,
          asset,
        });
      };
      const jobAssets: RenderJobAsset[] = [
        await createAsset(JobAssetType.Scene),
        await createAsset(JobAssetType.Octree),
      ];
      if (data.assets?.emitterGrid) {
        jobAssets.push(await createAsset(JobAssetType.EmitterGrid));
      }
      if (data.skyMode === 'skymap') {
        if (!assets.skymap) {
          throw new BadRequestException(
            'Asset type for skymap is required when sky mode is skymap',
          );
        }
        jobAssets.push(
          await createAsset(JobAssetType.Skymap, assets.skymap.type),
        );
      } else if (data.skyMode === 'skybox') {
        for (const face of skyboxFaces) {
          const key = getSkyboxAssetKey(face);
          if (!assets[key]) {
            throw new BadRequestException(
              `Asset type for ${key} is required when sky mode is skybox`,
            );
          }
          jobAssets.push(
            await createAsset(
              key as unknown as JobAssetType,
              assets[key]?.type,
            ),
          );
        }
      }
      return manager.save(
        RenderJob,
        manager.create(RenderJob, {
          spp: data.spp,
          width: data.width,
          height: data.height,
          createDump: data.createDump ?? false,
          skyMode: data.skyMode ?? null,
          minimumRam: data.minimumRam ?? 0,
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          user: { id: userId },
          assets: jobAssets,
          resourcePacks: data.resourcePacks.map(({ id }, orderIndex) =>
            manager.create(RenderJobResourcePack, {
              resourcePackId: id,
              orderIndex,
            }),
          ),
          workUnits: calculateWorkUnits(data.width, data.height, data.spp),
          tipPerTask: BigInt(data.tipPerTask ?? 0),
          visibility: data.visibility,
        }),
      );
    });
    const uploadUrls: Partial<Record<JobAssetType, string>> = {};
    for (const assignment of job.assets) {
      uploadUrls[assignment.role] = await this.storageService.getUploadUrl(
        assignment.asset.storageKey,
        60 * 60,
      );
    }
    return {
      id: job.id,
      expiresAt: job.expiresAt,
      uploadUrls: {
        ...uploadUrls,
        scene: uploadUrls.scene!,
        octree: uploadUrls.octree!,
      },
    };
  }

  @ApiOperation({
    summary: 'Start a render job',
    description: 'Call this after all required files have been uploaded',
  })
  @ApiBearerAuth('access-token')
  @ApiResponse({
    status: HttpStatus.ACCEPTED,
    description: 'The job has been queued',
  })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description: 'The job is not a draft or required scene files are missing',
  })
  @Post(':id/start')
  @HttpCode(HttpStatus.ACCEPTED)
  async startJob(
    @Param('id') id: number,
    @CurrentUserId() userId: number,
  ): Promise<void> {
    const job = await this.jobs.findOne({
      where: { id, user: { id: userId } },
      relations: { assets: { asset: true } },
    });
    if (!job) {
      throw new NotFoundException();
    }
    if (job.status !== RenderJobStatus.Draft) {
      // fast-fail optimization
      throw new ConflictException('Job is not a draft');
    }

    const assetKey = (role: JobAssetType) => {
      const assignment = job.assets.find((asset) => asset.role === role);
      if (!assignment) throw new ConflictException(`Missing ${role} asset`);
      return assignment.asset.storageKey;
    };
    const exists = (role: JobAssetType) =>
      this.storageService.checkKeyExists(assetKey(role));
    const scene: unknown = JSON.parse(
      await this.storageService
        .getAsString(assetKey(JobAssetType.Scene))
        .catch((e) => {
          if (e instanceof NotFoundException) {
            throw new ConflictException('Missing scene file');
          }
          throw e;
        }),
    );
    if (job.hasEmitterGrid == null) {
      const hasEmitterGrid =
        typeof scene === 'object' &&
        scene != null &&
        'emitterSamplingStrategy' in scene &&
        scene.emitterSamplingStrategy !== 'NONE' &&
        !!scene.emitterSamplingStrategy;
      job.hasEmitterGrid = hasEmitterGrid;
      await this.jobs.update({ id: job.id }, { hasEmitterGrid });
    }
    if (!(await exists(JobAssetType.Octree))) {
      throw new ConflictException('Missing octree file');
    }
    if (job.hasEmitterGrid) {
      if (!(await exists(JobAssetType.EmitterGrid))) {
        throw new ConflictException('Missing emittergrid file');
      }
    }

    const skyAssets: JobAssetType[] = [
      ...(job.skyMode === 'skymap' ? [JobAssetType.Skymap] : []),
      ...(job.skyMode === 'skybox'
        ? (skyboxFaces.map(getSkyboxAssetKey) as unknown[] as JobAssetType[])
        : []),
    ];
    for (const asset of skyAssets) {
      if (!(await exists(asset))) {
        throw new ConflictException(`Missing ${asset} file`);
      }
    }

    const { tileSize, maxSppPerTask } = getTileSize(job);
    const tasks: QueryDeepPartialEntity<RenderTask>[] = [];
    const columns = getTileRanges(job.width, tileSize);
    const rows = getTileRanges(job.height, tileSize);
    for (const { offset: y, size: height } of rows) {
      for (const { offset: x, size: width } of columns) {
        for (let sample = 0; sample < job.spp; sample += maxSppPerTask) {
          const spp = Math.min(maxSppPerTask, job.spp - sample);
          tasks.push({
            x,
            y,
            spp,
            width,
            height,
            workUnits: calculateWorkUnits(width, height, spp),
            tip: job.tipPerTask,
            job: { id },
          });
        }
      }
    }

    await this.dataSource.transaction(async (entityManager) => {
      const affected = await entityManager.update(
        RenderJob,
        {
          id,
          user: { id: userId },
          status: RenderJobStatus.Draft,
        },
        {
          status: RenderJobStatus.Queued,
          // Overlapping tasks need dumps to merge their samples
          createDump: job.createDump || maxSppPerTask < job.spp,
        },
      );
      if (affected.affected !== 1) {
        // this ensures atomic job start / task creation
        throw new ConflictException('Job is not a draft');
      }

      const totalTips = BigInt(tasks.length) * job.tipPerTask;
      if (totalTips > 0n) {
        await this.accounting.charge(entityManager, userId, {
          amount: totalTips,
          type: CreditTransactionType.JobFee,
          jobId: id,
        });
      }

      await entityManager.insert(RenderTask, tasks);
      await this.jobHistory.append(entityManager, {
        jobId: job.id,
        type: RenderJobEventType.JobQueued,
      });
    });

    this.jobsBus.publish(new JobStartedEvent(id));
  }

  @ApiOperation({ summary: 'Get the download url of a scene file of a job' })
  @ApiBearerAuth('access-token')
  @ApiParam({ name: 'file', enum: JobAssetType })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'The file does not exist',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description:
      'A download URL for the requested file, valid for at least 1 hour',
    type: UrlResponse,
  })
  @Get(':id/files/:file')
  async getJobFile(
    @Param('id') id: number,
    @Param('file') type: JobAssetType,
    @CurrentUserId() userId: number,
  ): Promise<UrlResponse> {
    const job = await this.jobs.findOne({
      where: { id, user: { id: userId } },
      select: { id: true, hasEmitterGrid: true, skyMode: true },
    });
    if (!job) {
      throw new NotFoundException();
    }
    if (!Object.values(JobAssetType).includes(type)) {
      throw new BadRequestException(`Unknown file type: ${type}`);
    }

    switch (type) {
      case JobAssetType.Scene:
      case JobAssetType.Octree:
        return {
          url: await this.schedulerService.getAssetUrl(id, type),
        };
      case JobAssetType.EmitterGrid: {
        if (job.hasEmitterGrid !== true) {
          throw new NotFoundException(
            'This scene does not have an emittergrid',
          );
        }
        return {
          url: await this.schedulerService.getAssetUrl(id, type),
        };
      }
      case JobAssetType.Skymap: {
        if (job.skyMode !== 'skymap') {
          throw new NotFoundException('This scene does not have a skymap');
        }
        return {
          url: await this.schedulerService.getAssetUrl(id, type),
        };
      }
      case JobAssetType.SkyboxFront:
      case JobAssetType.SkyboxBack:
      case JobAssetType.SkyboxLeft:
      case JobAssetType.SkyboxRight:
      case JobAssetType.SkyboxTop:
      case JobAssetType.SkyboxBottom: {
        if (job.skyMode !== 'skybox') {
          throw new NotFoundException('This scene does not have a skybox');
        }
        return {
          url: await this.schedulerService.getAssetUrl(id, type),
        };
      }
      default:
        throw new NotFoundException(`Unknown file type: ${type as any}`);
    }
  }

  @ApiOperation({ summary: 'Abort a job' })
  @ApiBearerAuth('access-token')
  @ApiResponse({
    status: HttpStatus.NO_CONTENT,
    description: 'The job was aborted',
  })
  @ApiResponse({
    status: HttpStatus.CONFLICT,
    description:
      'The job could not be aborted because it is not queued or running',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'The job does not exist or the user cannot access it',
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post(':id/abort')
  async abortJob(
    @Param('id') id: number,
    @CurrentUserId() userId: number,
  ): Promise<void> {
    const job = await this.jobs.findOne({
      where: { id, user: { id: userId } },
    });
    if (!job) {
      throw new NotFoundException();
    }
    await this.jobsService.abortJob(job.id);
  }

  @ApiOperation({
    summary: 'Get the completed tiles of a job',
    deprecated: true,
    description:
      'Public jobs are accessible without authentication. Private jobs are accessible only to their owner.',
    security: [{}, { 'access-token': [] }],
  })
  @ApiBearerAuth('access-token')
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'The job does not exist or the user cannot access it',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description:
      'The completed tiles sorted by row and then column, with each (x, y) position returned once using the completed task with the lowest ID.',
    type: TileResponse,
    isArray: true,
  })
  @Get(':id/tiles')
  @OptionalAuth()
  async getJobTiles(
    @Param('id') id: number,
    @CurrentUserId() userId: number | undefined,
  ): Promise<TileResponse[]> {
    const job = await this.jobs.findOne({
      select: { id: true },
      where: [
        { id, visibility: RenderJobVisibility.Public },
        ...(userId === undefined ? [] : [{ id, user: { id: userId } }]),
      ],
    });
    if (!job) {
      throw new NotFoundException();
    }

    const tasks = await this.dataSource.getRepository(RenderTask).find({
      where: { job: { id: job.id }, status: RenderTaskStatus.Completed },
      select: {
        id: true,
        x: true,
        y: true,
        width: true,
        height: true,
        currentSpp: true,
        spp: true,
      },
      order: { y: 'ASC', x: 'ASC', id: 'ASC' },
    });
    const uniqueTasks = new Map<string, RenderTask>();
    for (const task of tasks) {
      // Keep the oldest completed task at each position for stable tile URLs.
      const position = `${task.x},${task.y}`;
      if (!uniqueTasks.has(position)) {
        uniqueTasks.set(position, task);
      }
    }
    const tiles = await Promise.all(
      [...uniqueTasks.values()].map(async (task) => ({
        x: task.x,
        y: task.y,
        width: task.width,
        height: task.height,
        progress: task.currentSpp / task.spp,
        url: await this.storageService.getDownloadUrl(
          `jobs/${job.id}/results/${task.id}/tile.png`,
          15 * 60, // 15 minutes
          60 * 60, // 1 hour
        ),
      })),
    );
    return tiles;
  }

  @Get(':id/results/:file')
  @OptionalAuth()
  @ApiOperation({
    summary: 'Get the download URL for a result file of a render job',
    description:
      'Public jobs are accessible without authentication. Private jobs are accessible only to their owner.',
    security: [{}, { 'access-token': [] }],
  })
  @ApiBearerAuth('access-token')
  @ApiParam({
    name: 'file',
    enum: ['image', 'dump'],
    description:
      'The dump is only available if the job was created with createDump set to true',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    type: UrlResponse,
    description:
      'A download URL for the requested file, valid for at least 1 hour',
  })
  @ApiResponse({
    status: HttpStatus.BAD_REQUEST,
    description: ' The requested file is invalid or not available for this job',
  })
  @ApiResponse({
    status: HttpStatus.NOT_FOUND,
    description: 'The job does not exist or the user cannot access it',
  })
  async getJobResultFile(
    @CurrentUserId() userId: number | undefined,
    @Param('id') id: number,
    @Param('file') file: 'image' | 'dump',
  ): Promise<UrlResponse> {
    const job = await this.dataSource.getRepository(RenderJob).findOne({
      where: [
        { id, visibility: RenderJobVisibility.Public },
        ...(userId === undefined ? [] : [{ id, user: { id: userId } }]),
      ],
    });
    if (!job) {
      throw new NotFoundException();
    }
    if (job.status !== RenderJobStatus.Completed) {
      throw new BadRequestException(
        'Result files not available for incomplete jobs',
      );
    }
    if (file === 'image') {
      return {
        url: await this.storageService.getDownloadUrl(
          `jobs/${job.id}/result.png`,
          60 * 60, // 1 hour
          24 * 60 * 60, // 24 hours
        ),
      };
    } else if (file === 'dump') {
      if (job.createDump !== true) {
        throw new BadRequestException(
          'Dump file not available for jobs created with createDump set to false',
        );
      }
      return {
        url: await this.storageService.getDownloadUrl(
          `jobs/${job.id}/result.dump`,
          60 * 60, // 1 hour
          24 * 60 * 60, // 24 hours
        ),
      };
    } else {
      throw new BadRequestException('Invalid file type');
    }
  }
}
