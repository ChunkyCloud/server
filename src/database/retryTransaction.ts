import { setTimeout } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';

const logger = new Logger('retryTransaction');
const maxRetries = 3;

// The callback must start a fresh transaction on every attempt and must not
// publish events or perform other external side effects before it commits.
export async function retryTransaction<T>(
  transaction: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await transaction();
    } catch (error) {
      const driverError =
        error instanceof QueryFailedError
          ? (error.driverError as { errno?: number; code?: string })
          : undefined;
      const retryable =
        driverError?.errno === 1213 ||
        driverError?.errno === 1020 ||
        driverError?.code === 'ER_LOCK_DEADLOCK' ||
        driverError?.code === 'ER_CHECKREAD';
      if (!retryable) throw error;

      const exhausted = attempt >= maxRetries;
      const retryInMs = exhausted
        ? undefined
        : 25 * 2 ** attempt + Math.floor(Math.random() * 25);
      logger.warn({
        message: exhausted
          ? 'Database transaction conflict; retry limit reached'
          : 'Database transaction conflict; retrying transaction',
        code: driverError?.code,
        errno: driverError?.errno,
        attempt: attempt + 1,
        maxAttempts: maxRetries + 1,
        retryInMs,
        stack: error instanceof Error ? error.stack : undefined,
      });
      if (exhausted) throw error;
      await setTimeout(retryInMs);
    }
  }
}
