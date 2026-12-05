import { Worker, type Job } from 'bullmq';
import { logger } from '../config/logger';
import { createQueueConnection } from '../config/redis';
import { QUEUE_NAMES, type VariantLookupJobData } from '../queues';
import { runVariantLookup } from '../services/variantLookup.service';
import { logJobLifecycle } from './jobLogging';

/**
 * Variant price lookups. One at a time per replica: this is background work,
 * and the shared rate limiter already spaces requests to each marketplace.
 */
export function createVariantWorker(): Worker<VariantLookupJobData> {
  const worker = new Worker<VariantLookupJobData>(
    QUEUE_NAMES.variantLookup,
    async (job: Job<VariantLookupJobData>) => {
      const { productId, variantId, bypassCache } = job.data;
      return runVariantLookup(productId, variantId, {
        jobId: job.id ?? `${job.name}:${productId}:${variantId}`,
        bypassCache,
        // `attemptsMade` counts finished attempts; this is the last one when it reaches the cap.
        finalAttempt: job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
      });
    },
    {
      connection: createQueueConnection('variant-worker'),
      concurrency: 1,
    },
  );

  logJobLifecycle(worker, ({ productId, userId, marketplace, variantId, bypassCache }) => ({
    productId,
    userId,
    marketplace,
    variantId,
    bypassCache,
  }));

  worker.on('error', (err) => logger.error({ err }, 'variant worker error'));

  return worker;
}
