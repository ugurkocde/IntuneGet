// Only expose events emitted by the batch orchestrator.
export const BATCH_COMPLETED = 'batch.completed';

export function isSupportedWebhookEvent(value: unknown): value is typeof BATCH_COMPLETED {
  return value === BATCH_COMPLETED;
}
