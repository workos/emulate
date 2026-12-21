import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Store } from '../core/store.js';
import { getWorkOSStore } from './store.js';
import { DEFAULT_RETRY_CONFIG, EventBus, WEBHOOK_RETRY_CONFIG_KEY, type WebhookRetryConfig } from './event-bus.js';

describe('EventBus', () => {
  let store: Store;
  let bus: EventBus;
  let fetchSpy: Mock<typeof fetch> | undefined;

  beforeEach(() => {
    store = new Store();
    bus = new EventBus(store);
  });

  // bun test runs every file in one process: restore here so a failing
  // assertion can never leak a mocked fetch into later spec files.
  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
  });

  it('stores events on emit', () => {
    const ws = getWorkOSStore(store);
    bus.emit({ event: 'user.created', data: { id: 'user_1', email: 'test@example.com' } });

    const events = ws.events.all();
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('user.created');
    expect(events[0].data).toEqual({ id: 'user_1', email: 'test@example.com' });
    expect(events[0].environment_id).toBeNull();
  });

  it('stores environment_id when provided', () => {
    const ws = getWorkOSStore(store);
    bus.emit({ event: 'user.created', data: {}, environment_id: 'env_123' });

    const events = ws.events.all();
    expect(events[0].environment_id).toBe('env_123');
  });

  it('stores multiple events in order', () => {
    const ws = getWorkOSStore(store);
    bus.emit({ event: 'user.created', data: { id: '1' } });
    bus.emit({ event: 'user.updated', data: { id: '1' } });
    bus.emit({ event: 'organization.created', data: { id: '2' } });

    const events = ws.events.all();
    expect(events).toHaveLength(3);
    expect(events.map((e) => e.event)).toEqual(['user.created', 'user.updated', 'organization.created']);
  });

  it('does not deliver to disabled webhook endpoints', () => {
    const ws = getWorkOSStore(store);
    ws.webhookEndpoints.insert({
      object: 'webhook_endpoint',
      endpoint_url: 'http://localhost:9999/webhook',
      secret: 'whsec_test',
      status: 'disabled',
      events: [],
    });

    bus.rebuildIndex();
    // This should not attempt delivery (no fetch error even though URL is unreachable)
    bus.emit({ event: 'user.created', data: {} });
    expect(ws.events.all()).toHaveLength(1);
  });

  it('filters webhook endpoints by event subscription', () => {
    const ws = getWorkOSStore(store);
    ws.webhookEndpoints.insert({
      object: 'webhook_endpoint',
      endpoint_url: 'http://localhost:9999/webhook',
      secret: 'whsec_test',
      status: 'enabled',
      events: ['organization.created'],
    });

    bus.rebuildIndex();
    // user.created should not match the endpoint's filter
    bus.emit({ event: 'user.created', data: {} });
    expect(ws.events.all()).toHaveLength(1);
  });

  it('delivers to webhook endpoint with correct HMAC signature', async () => {
    const ws = getWorkOSStore(store);
    const secret = 'whsec_test_verify_signature';
    let receivedBody: string | undefined;
    let receivedSignature: string | undefined;

    // Mock fetch to capture the delivery
    fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('ok'));

    ws.webhookEndpoints.insert({
      object: 'webhook_endpoint',
      endpoint_url: 'http://localhost:9999/webhook',
      secret,
      status: 'enabled',
      events: [],
    });

    bus.rebuildIndex();
    bus.emit({ event: 'user.created', data: { id: 'user_1' } });

    // Wait for async delivery
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Count this endpoint's delivery, not every call on the spy: `fetch` is global, so a
    // delivery still in flight from another suite lands here too — and could even be
    // calls[0], which would make the signature assertions below check someone else's body.
    const deliveries = fetchSpy.mock.calls.filter(([url]) => url === 'http://localhost:9999/webhook');
    expect(deliveries).toHaveLength(1);
    const [, init] = deliveries[0];
    receivedBody = init!.body as string;
    receivedSignature = (init!.headers as Record<string, string>)['WorkOS-Signature'];

    // Verify signature format
    expect(receivedSignature).toMatch(/^t=\d{13}, v1=[a-f0-9]{64}$/);

    // Verify HMAC is correct
    const match = receivedSignature!.match(/^t=(\d+), v1=([a-f0-9]+)$/)!;
    const [, timestamp, hash] = match;
    const expectedHash = createHmac('sha256', secret).update(`${timestamp}.${receivedBody}`).digest('hex');
    expect(hash).toBe(expectedHash);
  });

  it('does not block when webhook delivery times out', async () => {
    const ws = getWorkOSStore(store);

    // Mock fetch to simulate a slow endpoint
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      // Cast: Bun types `fetch` with a `preconnect` property the mock closure doesn't need.
      (() => new Promise((resolve) => setTimeout(() => resolve(new Response('ok')), 10000))) as unknown as typeof fetch,
    );

    ws.webhookEndpoints.insert({
      object: 'webhook_endpoint',
      endpoint_url: 'http://localhost:9999/webhook',
      secret: 'whsec_test',
      status: 'enabled',
      events: [],
    });

    bus.rebuildIndex();
    // emit() should return immediately (fire-and-forget)
    const start = Date.now();
    bus.emit({ event: 'user.created', data: {} });
    const elapsed = Date.now() - start;

    // Should complete in under 100ms (not waiting for 10s fetch)
    expect(elapsed).toBeLessThan(100);
    expect(ws.events.all()).toHaveLength(1);
  });

  describe('retries', () => {
    const URL_A = 'http://localhost:9998/retry-webhook';

    /** One catch-all endpoint, and a bus whose deliveries the test can await. */
    const setup = (retryConfig?: Partial<WebhookRetryConfig>) => {
      const bus = new EventBus(store, retryConfig ? { retryConfig } : {});
      getWorkOSStore(store).webhookEndpoints.insert({
        object: 'webhook_endpoint',
        endpoint_url: URL_A,
        secret: 'whsec_test',
        status: 'enabled',
        events: [],
      });
      bus.rebuildIndex();
      const deliver = spyOn(bus as unknown as { deliver: (...args: unknown[]) => Promise<void> }, 'deliver');
      /** The backoffs the bus waited, in ms, with each wait skipped so the test does not sit through it. */
      const waits: number[] = [];
      spyOn(bus as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockImplementation(async (ms) => {
        waits.push(ms);
      });
      return { bus, deliver, waits };
    };
    const failingFetch = () =>
      (fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
        (async () => new Response('no', { status: 500 })) as unknown as typeof fetch,
      ));
    const attempts = () => fetchSpy!.mock.calls.filter(([url]) => url === URL_A).length;

    it('keeps the default schedule: 3 retries, 1 s doubling to at most 10 s', async () => {
      expect(DEFAULT_RETRY_CONFIG).toEqual({
        maxRetries: 3,
        initialDelayMs: 1000,
        maxDelayMs: 10000,
        backoffMultiplier: 2,
      });
      failingFetch();
      const { bus, deliver, waits } = setup();

      bus.emit({ event: 'user.created', data: {} });
      await deliver.mock.results[0].value;

      expect(attempts()).toBe(4);
      expect(waits).toEqual([1000, 2000, 4000]);
      expect(bus.getDeadLetterQueue()).toHaveLength(1);
    });

    it('reads the retry config createEmulator stores, at each delivery, filling the rest from the defaults', async () => {
      failingFetch();
      const { bus, deliver, waits } = setup();
      // Stored after the bus exists, as createEmulator stores its option after the routes register.
      store.setData(WEBHOOK_RETRY_CONFIG_KEY, { maxRetries: 5, maxDelayMs: 3000 });

      bus.emit({ event: 'user.created', data: {} });
      await deliver.mock.results[0].value;

      expect(attempts()).toBe(6);
      expect(waits).toEqual([1000, 2000, 3000, 3000, 3000]);
    });

    it('signs each attempt with a fresh timestamp over the same body', async () => {
      failingFetch();
      const { bus, deliver } = setup({ maxRetries: 2 });
      // A clock that moves only when the bus waits out a backoff, so each attempt has its own time.
      let now = 1_700_000_000_000;
      const clock = spyOn(Date, 'now').mockImplementation(() => now);
      spyOn(bus as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockImplementation(async (ms) => {
        now += ms;
      });
      try {
        bus.emit({ event: 'user.created', data: {} });
        await deliver.mock.results[0].value;
      } finally {
        clock.mockRestore();
      }

      const sent = fetchSpy!.mock.calls
        .filter(([url]) => url === URL_A)
        .map(([, init]) => ({
          body: String(init!.body),
          signature: (init!.headers as Record<string, string>)['WorkOS-Signature'],
        }));
      expect(sent).toHaveLength(3);
      expect(new Set(sent.map(({ body }) => body)).size).toBe(1);
      const timestamps = sent.map(({ body, signature }) => {
        const [, timestamp, hash] = signature.match(/^t=(\d+), v1=([0-9a-f]+)$/)!;
        expect(hash).toBe(createHmac('sha256', 'whsec_test').update(`${timestamp}.${body}`).digest('hex'));
        return Number(timestamp);
      });
      expect(timestamps).toEqual([1_700_000_000_000, 1_700_000_001_000, 1_700_000_003_000]);
    });

    it('delivers once with maxRetries 0', async () => {
      failingFetch();
      const { bus, deliver, waits } = setup({ maxRetries: 0 });

      bus.emit({ event: 'user.created', data: {} });
      await deliver.mock.results[0].value;

      expect(attempts()).toBe(1);
      expect(waits).toEqual([]);
      expect(bus.getDeadLetterQueue()).toHaveLength(1);
    });

    it('keeps only the 100 most recent failed deliveries, oldest first', async () => {
      failingFetch();
      const { bus, deliver } = setup({ maxRetries: 0 });
      for (let i = 0; i < 101; i++) {
        bus.emit({ event: 'user.created', data: { index: i } });
        await deliver.mock.results[i].value;
      }

      expect(bus.getDeadLetterQueue().map(({ event }) => event.data.index)).toEqual(
        Array.from({ length: 100 }, (_, i) => i + 1),
      );
    });

    it('does not hold up other events while one waits for a retry, and a cancel ends the wait', async () => {
      // Real timers here: the first event fails and waits a minute for its retry.
      const bus = new EventBus(store, { retryConfig: { maxRetries: 1, initialDelayMs: 60_000 } });
      getWorkOSStore(store).webhookEndpoints.insert({
        object: 'webhook_endpoint',
        endpoint_url: URL_A,
        secret: 'whsec_test',
        status: 'enabled',
        events: [],
      });
      bus.rebuildIndex();
      const deliver = spyOn(bus as unknown as { deliver: (...args: unknown[]) => Promise<void> }, 'deliver');
      fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
        (async (_url: string, init: RequestInit) =>
          new Response('', {
            status: String(init.body).includes('user.created') ? 500 : 200,
          })) as unknown as typeof fetch,
      );

      bus.emit({ event: 'user.created', data: {} });
      bus.emit({ event: 'user.updated', data: {} });
      await deliver.mock.results[1].value;
      const bodies = () => fetchSpy!.mock.calls.filter(([url]) => url === URL_A).map(([, init]) => String(init!.body));
      expect(bodies().some((body) => body.includes('user.updated'))).toBe(true);

      bus.cancelPendingDeliveries();
      const ended = await Promise.race([
        (deliver.mock.results[0].value as Promise<void>).then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 500)),
      ]);
      expect(ended).toBe(true);
      // Cancelled, not failed: nothing is dead-lettered, and the retry never ran.
      expect(bus.getDeadLetterQueue()).toHaveLength(0);
      expect(bodies().filter((body) => body.includes('user.created'))).toHaveLength(1);

      // The bus still delivers after a cancel, as it must after reset().
      bus.emit({ event: 'user.deleted', data: {} });
      await deliver.mock.results[2].value;
      expect(bodies().some((body) => body.includes('user.deleted'))).toBe(true);
    });

    it('starts no delivery after stopDeliveries, while cancelPendingDeliveries lets later ones run', async () => {
      failingFetch();
      const { bus, deliver } = setup({ maxRetries: 0 });

      bus.cancelPendingDeliveries();
      bus.emit({ event: 'user.created', data: {} });
      await deliver.mock.results[0].value;
      expect(attempts()).toBe(1);

      bus.stopDeliveries();
      bus.emit({ event: 'user.updated', data: {} });
      await deliver.mock.results[1].value;
      // A cancel after the stop, as a reset() would send, does not start deliveries again.
      bus.cancelPendingDeliveries();
      bus.emit({ event: 'user.deleted', data: {} });
      await deliver.mock.results[2].value;
      expect(attempts()).toBe(1);
      expect(bus.getDeadLetterQueue()).toHaveLength(1);
    });

    it('aborts an attempt still waiting for a response when cancelled', async () => {
      const bus = new EventBus(store);
      getWorkOSStore(store).webhookEndpoints.insert({
        object: 'webhook_endpoint',
        endpoint_url: URL_A,
        secret: 'whsec_test',
        status: 'enabled',
        events: [],
      });
      bus.rebuildIndex();
      const deliver = spyOn(bus as unknown as { deliver: (...args: unknown[]) => Promise<void> }, 'deliver');
      // A receiver that never answers: only the abort signal ends the request.
      fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
        ((_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) =>
            init.signal!.addEventListener('abort', () => reject(init.signal!.reason)),
          )) as unknown as typeof fetch,
      );

      bus.emit({ event: 'user.created', data: {} });
      bus.cancelPendingDeliveries();
      await deliver.mock.results[0].value;

      expect(attempts()).toBe(1);
      expect(bus.getDeadLetterQueue()).toHaveLength(0);
    });
  });
});
