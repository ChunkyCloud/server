import { EventEmitter } from 'node:events';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  JobMergeStartedEvent,
  JobsBus,
  RenderTasksAvailableEvent,
} from '../jobs/jobs.bus';
import { NodesController } from './nodes.controller';
import { WorkerNodesController } from './workerNodes.controller';
import { WorkerNode } from './entities/workerNode.entity';
import { NodesService } from './nodes.service';
import { SchedulerService } from './scheduler.service';
import { StorageService } from '../storage/storage.service';
import { RenderNode } from './entities/renderNode.entity';
import { TaskPollQueryDto } from './dto/taskPollQuery.dto';
import { pollForTask } from './pollForTask';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Task long polling', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function setup() {
    const req = Object.assign(new EventEmitter(), { aborted: false });
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      end: jest.fn(),
    });
    const bus = new JobsBus();
    const getTask = jest
      .fn<() => Promise<{ id: number } | null>>()
      .mockResolvedValue(null);
    const poll = () =>
      pollForTask({
        req: req as Request,
        res: res as unknown as Response,
        bus,
        accepts: (event) => event instanceof RenderTasksAvailableEvent,
        getTask,
      });
    const expectClean = () => {
      expect(jest.getTimerCount()).toBe(0);
      expect(req.listenerCount('aborted')).toBe(0);
      expect(res.listenerCount('close')).toBe(0);
      const calls = getTask.mock.calls.length;
      bus.publish(new RenderTasksAvailableEvent());
      expect(getTask).toHaveBeenCalledTimes(calls);
    };
    return { req, res, bus, getTask, poll, expectClean };
  }

  it('sends an immediate task once and removes timers and listeners', async () => {
    const f = setup();
    f.getTask.mockResolvedValue({ id: 1 });
    await f.poll();
    expect(f.res.status).toHaveBeenCalledTimes(1);
    expect(f.res.status).toHaveBeenCalledWith(200);
    expect(f.res.json).toHaveBeenCalledWith({ id: 1 });
    f.expectClean();
  });

  it('times out while idle and stops receiving events', async () => {
    const f = setup();
    await f.poll();
    await jest.advanceTimersByTimeAsync(25000);
    expect(f.res.status).toHaveBeenCalledWith(204);
    expect(f.res.end).toHaveBeenCalledTimes(1);
    expect(f.res.json).not.toHaveBeenCalled();
    f.expectClean();
  });

  it('does not send a late task after timing out during the initial lookup', async () => {
    const f = setup(),
      lookup = deferred<{ id: number } | null>();
    f.getTask.mockReturnValueOnce(lookup.promise);
    const polling = f.poll();
    await jest.advanceTimersByTimeAsync(25000);
    lookup.resolve({ id: 1 });
    await polling;
    expect(f.res.status.mock.calls).toEqual([[204]]);
    expect(f.res.json).not.toHaveBeenCalled();
    f.expectClean();
  });

  it('does not write after a disconnect during the initial lookup', async () => {
    const f = setup(),
      lookup = deferred<{ id: number } | null>();
    f.getTask.mockReturnValueOnce(lookup.promise);
    const polling = f.poll();
    f.res.emit('close');
    lookup.resolve({ id: 1 });
    await polling;
    expect(f.res.status).not.toHaveBeenCalled();
    expect(f.res.json).not.toHaveBeenCalled();
    f.expectClean();
  });

  it('does not treat a fully received GET request as a client disconnect', async () => {
    const f = setup(),
      lookup = deferred<{ id: number } | null>();
    f.getTask.mockReturnValueOnce(lookup.promise);
    const polling = f.poll();
    f.req.emit('close');
    lookup.resolve({ id: 1 });
    await polling;
    expect(f.res.json).toHaveBeenCalledWith({ id: 1 });
    f.expectClean();
  });

  it('stops responding when the request is aborted', async () => {
    const f = setup(),
      lookup = deferred<{ id: number } | null>();
    f.getTask.mockReturnValueOnce(lookup.promise);
    const polling = f.poll();
    f.req.aborted = true;
    f.req.emit('aborted');
    lookup.resolve({ id: 1 });
    await polling;
    expect(f.res.status).not.toHaveBeenCalled();
    f.expectClean();
  });

  it('coalesces events during a lookup into one sequential recheck', async () => {
    const f = setup(),
      lookup = deferred<{ id: number } | null>();
    f.getTask.mockReturnValueOnce(lookup.promise);
    const polling = f.poll();
    for (let i = 0; i < 3; i++) f.bus.publish(new RenderTasksAvailableEvent());
    expect(f.getTask).toHaveBeenCalledTimes(1);
    lookup.resolve(null);
    await polling;
    expect(f.getTask).toHaveBeenCalledTimes(2);
    expect(f.res.status).not.toHaveBeenCalled();
    f.res.emit('close');
    f.expectClean();
  });

  it('does not lose an event arriving while an event-triggered lookup is running', async () => {
    const f = setup();
    await f.poll();
    const lookup = deferred<{ id: number } | null>();
    f.getTask
      .mockReturnValueOnce(lookup.promise)
      .mockResolvedValueOnce({ id: 2 });
    f.bus.publish(new RenderTasksAvailableEvent());
    f.bus.publish(new RenderTasksAvailableEvent());
    expect(f.getTask).toHaveBeenCalledTimes(2);
    lookup.resolve(null);
    await jest.advanceTimersByTimeAsync(0);
    expect(f.getTask).toHaveBeenCalledTimes(3);
    expect(f.res.json).toHaveBeenCalledTimes(1);
    expect(f.res.json).toHaveBeenCalledWith({ id: 2 });
    f.expectClean();
  });

  it('does not send a late error after a timeout during an event-triggered lookup', async () => {
    const f = setup();
    await f.poll();
    const lookup = deferred<{ id: number } | null>();
    f.getTask.mockReturnValueOnce(lookup.promise);
    f.bus.publish(new RenderTasksAvailableEvent());
    await jest.advanceTimersByTimeAsync(25000);
    lookup.reject(new Error('late DB failure'));
    await jest.advanceTimersByTimeAsync(0);
    expect(f.res.status.mock.calls).toEqual([[204]]);
    expect(f.res.end).toHaveBeenCalledTimes(1);
    f.expectClean();
  });

  it('keeps waiting through irrelevant events', async () => {
    const f = setup();
    await f.poll();
    f.bus.publish(new JobMergeStartedEvent(1));
    expect(f.getTask).toHaveBeenCalledTimes(1);
    f.getTask.mockResolvedValueOnce({ id: 3 });
    f.bus.publish(new RenderTasksAvailableEvent());
    await jest.advanceTimersByTimeAsync(0);
    expect(f.res.json).toHaveBeenCalledWith({ id: 3 });
    f.expectClean();
  });

  it('responds once with 500 for an active request when lookup fails', async () => {
    const f = setup();
    f.getTask.mockRejectedValueOnce(new Error('DB failure'));
    await f.poll();
    expect(f.res.status.mock.calls).toEqual([[500]]);
    expect(f.res.end).toHaveBeenCalledTimes(1);
    f.expectClean();
  });

  it('does not query for an already closed response', async () => {
    const f = setup();
    f.res.destroyed = true;
    await f.poll();
    expect(f.getTask).not.toHaveBeenCalled();
    f.expectClean();
  });

  it('also prevents a late response from the worker endpoint', async () => {
    const f = setup(),
      lookup = deferred<{ type: 'merge' }>();
    const controller = new WorkerNodesController(
      {
        getNextWorkerTask: () => lookup.promise,
      } as unknown as SchedulerService,
      f.bus,
    );
    const polling = controller.getNextWorkerTask(
      { id: 1 } as WorkerNode,
      f.req as Request,
      f.res as unknown as Response,
    );
    await jest.advanceTimersByTimeAsync(25000);
    lookup.resolve({ type: 'merge' });
    await polling;
    expect(f.res.status.mock.calls).toEqual([[204]]);
    expect(f.res.json).not.toHaveBeenCalled();
    f.expectClean();
  });

  it('checks for timeout after the renderer response finishes signing asset URLs', async () => {
    const f = setup(),
      signed = deferred<string>();
    const controller = new NodesController(
      {} as NodesService,
      {
        getNextRenderTask: () =>
          Promise.resolve({
            id: 1,
            job: {
              id: 1,
              assets: [
                {
                  role: 'scene',
                  asset: { filename: 'scene.json', storageKey: 'scene' },
                },
              ],
              resourcePacks: [],
            },
          }),
      } as unknown as SchedulerService,
      undefined!,
      f.bus,
      { getDownloadUrl: () => signed.promise } as unknown as StorageService,
    );
    const polling = controller.getNextTask(
      { id: 1 } as RenderNode,
      new TaskPollQueryDto(),
      f.req as Request,
      f.res as unknown as Response,
    );
    await jest.advanceTimersByTimeAsync(25000);
    signed.resolve('signed-url');
    await polling;
    expect(f.res.status.mock.calls).toEqual([[204]]);
    expect(f.res.json).not.toHaveBeenCalled();
    f.expectClean();
  });
});
