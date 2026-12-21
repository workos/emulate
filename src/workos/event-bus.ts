import type { Store } from '../core/index.js';
import { getWorkOSStore } from './store.js';
import type { WorkOSWebhookEndpoint, WorkOSEvent } from './entities.js';
import { signWebhookPayload } from './webhook-signer.js';
import type { WorkOSEventName } from './constants.js';

export interface EventPayload {
  event: WorkOSEventName | string;
  data: Record<string, unknown>;
  /** The organization the event occurred within, for payloads whose `data.organization_id` does not say. */
  organization_id?: string | null;
  environment_id?: string;
  /** Spec `context` envelope, delivered alongside `data` to webhook endpoints. */
  context?: Record<string, unknown>;
}

export interface WebhookRetryConfig {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
}

export interface EventBusOptions {
  /** Fields left out keep their default. Without it, the bus reads `webhookRetryConfig` from the store at each delivery. */
  retryConfig?: Partial<WebhookRetryConfig>;
  debugMode?: boolean;
}

/** The store key `createEmulator` keeps its `webhookRetryConfig` option under. */
export const WEBHOOK_RETRY_CONFIG_KEY = 'webhookRetryConfig';

export const DEFAULT_RETRY_CONFIG: WebhookRetryConfig = {
  maxRetries: 3,
  initialDelayMs: 1000,
  maxDelayMs: 10000,
  backoffMultiplier: 2,
};

const MAX_DEAD_LETTERS = 100;

interface DeadLetter {
  endpoint: WorkOSWebhookEndpoint;
  event: WorkOSEvent;
  error: Error;
}

export class EventBus {
  private endpointsByEvent = new Map<string, Set<string>>();
  private catchAllEndpoints = new Set<string>();
  private deadLetterQueue: DeadLetter[] = [];
  private retryConfig: Partial<WebhookRetryConfig> | undefined;
  private debugMode: boolean;
  /**
   * Aborted by `cancelPendingDeliveries`, which ends every attempt and backoff in flight and starts
   * a new controller, and by `stopDeliveries`, after which it stays aborted so no delivery starts.
   */
  private pending = new AbortController();
  /** Set by `stopDeliveries`: the bus then never starts a new controller, so no delivery starts again. */
  private stopped = false;

  constructor(
    private store: Store,
    options: EventBusOptions = {},
  ) {
    this.retryConfig = options.retryConfig;
    this.debugMode = options.debugMode ?? false;
  }

  /** Rebuild the event-type index.  Auto-called via collection hooks; call manually only in tests. */
  rebuildIndex(): void {
    this.endpointsByEvent.clear();
    this.catchAllEndpoints.clear();
    const ws = getWorkOSStore(this.store);
    for (const ep of ws.webhookEndpoints.all()) {
      if (ep.status !== 'enabled') continue;
      if (ep.events.length === 0) {
        this.catchAllEndpoints.add(ep.id);
      } else {
        for (const evt of ep.events) {
          const set = this.endpointsByEvent.get(evt) ?? new Set();
          set.add(ep.id);
          this.endpointsByEvent.set(evt, set);
        }
      }
    }
  }

  emit(payload: EventPayload): void {
    const ws = getWorkOSStore(this.store);
    const dataOrganizationId = payload.data.organization_id;

    const event = ws.events.insert({
      object: 'event',
      event: payload.event,
      data: payload.data,
      organization_id: payload.organization_id ?? (typeof dataOrganizationId === 'string' ? dataOrganizationId : null),
      environment_id: payload.environment_id ?? null,
      ...(payload.context ? { context: payload.context } : {}),
    });

    // Pre-filtered: only endpoints that care about this event
    const targetIds = new Set(this.catchAllEndpoints);
    const eventSpecific = this.endpointsByEvent.get(payload.event);
    if (eventSpecific) {
      for (const id of eventSpecific) targetIds.add(id);
    }

    for (const id of targetIds) {
      const endpoint = ws.webhookEndpoints.get(id);
      if (endpoint) this.deliver(endpoint, event).catch(() => {});
    }
  }

  private async deliver(endpoint: WorkOSWebhookEndpoint, event: WorkOSEvent): Promise<void> {
    const body = JSON.stringify({
      id: event.id,
      event: event.event,
      data: event.data,
      created_at: event.created_at,
      ...(event.context ? { context: event.context } : {}),
    });

    // Read per delivery rather than at construction: the bus is built when the routes register,
    // before createEmulator has put its options in the store.
    // A field left out, or set to undefined, keeps its default.
    const overrides = this.retryConfig ?? this.store.getData<Partial<WebhookRetryConfig>>(WEBHOOK_RETRY_CONFIG_KEY);
    const retryConfig: WebhookRetryConfig = {
      ...DEFAULT_RETRY_CONFIG,
      ...Object.fromEntries(Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined)),
    };
    const cancelled = this.pending.signal;

    let lastError: Error | null = null;
    let delay = Math.min(retryConfig.initialDelayMs, retryConfig.maxDelayMs);

    for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
      if (cancelled.aborted) return;
      try {
        if (this.debugMode) {
          console.log(
            `[EventBus] Delivering webhook attempt ${attempt + 1}/${retryConfig.maxRetries + 1} to ${endpoint.endpoint_url}`,
          );
        }

        const response = await fetch(endpoint.endpoint_url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            // Signed at each attempt: a receiver that rejects old timestamps would refuse a retry
            // that reused the first attempt's signature.
            'WorkOS-Signature': signWebhookPayload(body, endpoint.secret),
          },
          body,
          signal: AbortSignal.any([AbortSignal.timeout(5000), cancelled]),
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        if (this.debugMode) {
          console.log(`[EventBus] Webhook delivered successfully to ${endpoint.endpoint_url}`);
        }

        return; // Success
      } catch (error) {
        lastError = error as Error;

        if (this.debugMode) {
          console.log(`[EventBus] Webhook delivery failed (attempt ${attempt + 1}):`, error);
        }

        // Don't retry on the last attempt
        if (attempt < retryConfig.maxRetries) {
          await this.sleep(delay, cancelled);
          delay = Math.min(delay * retryConfig.backoffMultiplier, retryConfig.maxDelayMs);
        }
      }
    }

    // Cancelled during the last attempt: nothing failed that a retry should pick up again.
    if (cancelled.aborted) return;

    // All retries exhausted, add to dead letter queue
    if (this.debugMode) {
      console.log(`[EventBus] Adding webhook to dead letter queue: ${endpoint.endpoint_url}`);
    }

    this.enqueueDeadLetter({
      endpoint,
      event,
      error: lastError || new Error('Unknown error'),
    });
  }

  /** Resolves after `ms`, or as soon as `signal` aborts, so a long backoff holds no timer after a cancel. */
  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    });
  }

  /**
   * End every delivery in flight: the attempt waiting on a response and the backoff waiting for
   * the next one. A cancelled delivery is dropped, not dead-lettered. `close()` and `reset()` call
   * this, so a long retry schedule never keeps a timer or connection open after the emulator
   * closes, and an event from before a reset is not delivered after it. Later events deliver as
   * before.
   */
  cancelPendingDeliveries(): void {
    this.pending.abort();
    if (!this.stopped) this.pending = new AbortController();
  }

  /**
   * Cancel every delivery in flight and refuse new ones for good. `close()` calls this: a request
   * that the server is still finishing can emit an event after it, and that event must not start
   * a delivery or a retry timer once the emulator is closed.
   */
  stopDeliveries(): void {
    this.stopped = true;
    this.pending.abort();
  }

  private enqueueDeadLetter(item: DeadLetter): void {
    if (this.deadLetterQueue.length >= MAX_DEAD_LETTERS) this.deadLetterQueue.shift();
    this.deadLetterQueue.push(item);
  }

  /** Get the dead letter queue for inspection/testing */
  getDeadLetterQueue(): DeadLetter[] {
    return [...this.deadLetterQueue];
  }

  /** Clear the dead letter queue */
  clearDeadLetterQueue(): void {
    this.deadLetterQueue = [];
  }

  /** Retry all webhooks in the dead letter queue */
  async retryDeadLetterQueue(): Promise<{ success: number; failed: number }> {
    const queue = [...this.deadLetterQueue];
    this.deadLetterQueue = [];

    let success = 0;
    let failed = 0;

    for (const item of queue) {
      try {
        await this.deliver(item.endpoint, item.event);
        success++;
      } catch {
        failed++;
        this.enqueueDeadLetter(item);
      }
    }

    return { success, failed };
  }
}
