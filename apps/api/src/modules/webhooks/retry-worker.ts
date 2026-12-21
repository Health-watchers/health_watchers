import axios from 'axios';
import logger from '@api/utils/logger';
import { WebhookDeliveryModel, WebhookEventLogModel, type IWebhook } from './webhook.model';
import { buildOutboundDeliveryHeaders } from './webhook.service';
import { validateWebhookUrl } from '@api/utils/url-validator';
import { logBlockedOutboundRequest } from '@api/utils/ssrf-audit';

interface RetryConfig {
  maxRetries: number;
  backoffType: 'exponential' | 'linear' | 'fixed';
  initialDelayMs: number;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  backoffType: 'exponential',
  initialDelayMs: 1000,
};

function calculateBackoff(attempt: number, config: RetryConfig): number {
  switch (config.backoffType) {
    case 'exponential':
      return config.initialDelayMs * Math.pow(2, attempt);
    case 'linear':
      return config.initialDelayMs * (attempt + 1);
    case 'fixed':
    default:
      return config.initialDelayMs;
  }
}

export async function retryDelivery(deliveryId: string, webhook: IWebhook): Promise<boolean> {
  const delivery = await WebhookDeliveryModel.findById(deliveryId);
  if (!delivery) {
    logger.warn({ deliveryId }, 'Retry skipped: delivery not found');
    return false;
  }

  if (delivery.status === 'delivered') {
    logger.debug({ deliveryId }, 'Retry skipped: already delivered');
    return true;
  }

  const config: RetryConfig = webhook.retryConfig ?? DEFAULT_RETRY_CONFIG;

  if (delivery.attempts >= config.maxRetries && delivery.status === 'failed') {
    delivery.status = 'dead';
    await delivery.save();

    await WebhookEventLogModel.findOneAndUpdate(
      { deliveryId: delivery._id },
      { status: 'dead', error: `Exceeded max retries (${config.maxRetries})` }
    );

    logger.warn(
      { deliveryId, webhookId: String(webhook._id), attempts: delivery.attempts },
      'Delivery moved to dead letter queue'
    );
    return false;
  }

  const { valid, reason } = validateWebhookUrl(delivery.url);
  if (!valid) {
    delivery.status = 'dead';
    delivery.error = `Blocked URL: ${reason}`;
    await delivery.save();
    await logBlockedOutboundRequest({
      url: delivery.url,
      reason: reason || 'Blocked URL',
      source: 'webhook-retry',
      webhookId: String(webhook._id),
      deliveryId,
    });
    return false;
  }

  const payloadString = JSON.stringify(delivery.payload);
  const headers = buildOutboundDeliveryHeaders(webhook.secret, payloadString, delivery);
  const startedAt = Date.now();

  try {
    const response = await axios.post(delivery.url, payloadString, {
      headers,
      timeout: 10000,
      validateStatus: (s) => s >= 200 && s < 300,
    });

    delivery.status = 'delivered';
    delivery.attempts += 1;
    delivery.lastAttemptAt = new Date();
    delivery.responseStatus = response.status;
    delivery.durationMs = Date.now() - startedAt;
    delivery.requestHeaders = headers;
    delivery.error = undefined;
    await delivery.save();

    await WebhookEventLogModel.findOneAndUpdate(
      { deliveryId: delivery._id },
      { status: 'delivered', deliveredAt: new Date() }
    );

    logger.info(
      { deliveryId, webhookId: String(webhook._id), event: delivery.event },
      'Retry delivery succeeded'
    );
    return true;
  } catch (error) {
    delivery.attempts += 1;
    delivery.lastAttemptAt = new Date();
    delivery.durationMs = Date.now() - startedAt;
    delivery.requestHeaders = headers;
    delivery.error = error instanceof Error ? error.message : 'Unknown error';
    const resp = (error as any)?.response;
    if (resp) {
      delivery.responseStatus = resp.status;
      delivery.responseBody =
        typeof resp.data === 'string'
          ? resp.data.slice(0, 2000)
          : JSON.stringify(resp.data ?? '').slice(0, 2000);
    }

    if (delivery.attempts >= config.maxRetries) {
      delivery.status = 'dead';
      await delivery.save();

      await WebhookEventLogModel.findOneAndUpdate(
        { deliveryId: delivery._id },
        { status: 'dead', error: delivery.error }
      );

      logger.error(
        { deliveryId, webhookId: String(webhook._id), error: delivery.error },
        'Delivery permanently failed after max retries'
      );
    } else {
      const backoffMs = calculateBackoff(delivery.attempts - 1, config);
      delivery.nextRetryAt = new Date(Date.now() + backoffMs);
      delivery.status = 'pending';
      await delivery.save();

      logger.warn(
        { deliveryId, attempt: delivery.attempts, nextRetry: delivery.nextRetryAt },
        'Delivery failed, scheduled for retry'
      );
    }
    return false;
  }
}

/**
 * Re-attempt pending webhook deliveries whose `nextRetryAt` has passed.
 * Scheduled through the JobRegistry (`webhook-retry`, every 30s).
 */
export async function processDueWebhookRetries(now: Date = new Date()): Promise<number> {
  const dueDeliveries = await WebhookDeliveryModel.find({
    status: 'pending',
    nextRetryAt: { $lte: now },
  }).limit(50);

  if (dueDeliveries.length === 0) return 0;

  logger.info({ count: dueDeliveries.length }, 'Processing pending webhook retries');

  for (const delivery of dueDeliveries) {
    // Atomically bump nextRetryAt lease so overlapping workers cannot dispatch
    // the same pending delivery concurrently.
    if (typeof WebhookDeliveryModel.findOneAndUpdate === 'function') {
      const leased = await WebhookDeliveryModel.findOneAndUpdate(
        {
          _id: delivery._id,
          status: 'pending',
          nextRetryAt: { $lte: now },
        },
        { $set: { nextRetryAt: new Date(now.getTime() + 2 * 60_000) } },
        { new: true }
      );
      if (!leased) continue;
    }

    const webhook = await import('./webhook.model').then((m) =>
      m.WebhookModel.findById(delivery.webhookId)
    );
    if (!webhook) {
      delivery.status = 'dead';
      delivery.error = 'Webhook not found';
      await delivery.save();
      continue;
    }

    retryDelivery(String(delivery._id), webhook).catch((err) => {
      logger.error({ deliveryId: String(delivery._id), error: err }, 'Retry worker error');
    });
  }

  return dueDeliveries.length;
}
