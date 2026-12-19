import { HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { JobsBus, type JobsBusEvent } from '../jobs/jobs.bus';

const logger = new Logger('TaskPolling');

export async function pollForTask<T, R = T>({
  req,
  res,
  bus,
  accepts,
  getTask,
  prepareTask,
}: {
  req: Request;
  res: Response;
  bus: JobsBus;
  accepts: (event: JobsBusEvent) => boolean;
  getTask: () => Promise<T | null>;
  prepareTask?: (task: T) => Promise<R>;
}): Promise<void> {
  let finished = false;
  let inFlight = false;
  let pending = false;

  const closed = () =>
    finished || req.aborted || res.destroyed || res.writableEnded;
  const finish = () => {
    if (finished) return;
    finished = true;
    listener.remove();
    clearTimeout(timeout);
    req.off('aborted', onClose);
    res.off('close', onClose);
  };
  const onClose = () => finish();

  const poll = async () => {
    if (closed()) {
      finish();
      return;
    }
    if (inFlight) {
      // Coalesce events while a query is running, but do not lose a wake-up
      // that arrives after that query's database snapshot was taken.
      pending = true;
      return;
    }
    inFlight = true;
    try {
      do {
        pending = false;
        const task = await getTask();
        if (closed()) {
          finish();
          return;
        }
        if (task !== null) {
          // Once work is found, the idle polling deadline no longer applies.
          // Large merge responses may take longer to prepare than that deadline.
          clearTimeout(timeout);
          listener.remove();
          const response = prepareTask ? await prepareTask(task) : task;
          if (closed()) {
            finish();
            return;
          }
          finish();
          res.status(HttpStatus.OK).json(response);
          return;
        }
      } while (pending);
    } catch (error) {
      logger.error(
        'Getting next task failed',
        error instanceof Error ? error.stack : String(error),
      );
      if (!closed()) {
        finish();
        res.status(HttpStatus.INTERNAL_SERVER_ERROR).end();
      }
    } finally {
      inFlight = false;
    }
  };

  if (closed()) return;
  // Response close detects a disconnected client. Request close can also mean
  // the incoming GET has simply finished, while its response is still open.
  req.once('aborted', onClose);
  res.once('close', onClose);
  const listener = bus.subscribe((event) => {
    if (accepts(event)) void poll();
  });
  const timeout = setTimeout(() => {
    const respond = !closed();
    finish();
    if (respond) res.status(HttpStatus.NO_CONTENT).end();
  }, 25_000);

  // Subscribe before the first query so work appearing during it is not lost.
  await poll();
}
