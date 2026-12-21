import { describe, expect, it } from 'bun:test';
import { createServer } from 'node:http';
import { runCli, withCli } from './cli.test-utils.js';
import { createEmulator } from './index.js';
import { getWorkOSStore } from './workos/store.js';

/** A receiver that answers every delivery with a 500, so each one is retried until the budget runs out. */
async function failingReceiver() {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.writeHead(500).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/webhooks`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Register the receiver for organization.created and create one organization, as a client would. */
async function triggerDelivery(emulator: { url: string; apiKey: string }, receiverUrl: string) {
  const call = (path: string, body: unknown) =>
    fetch(`${emulator.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify(body),
    });
  expect(
    (await call('/webhook_endpoints', { endpoint_url: receiverUrl, events: ['organization.created'] })).status,
  ).toBe(201);
  expect((await call('/organizations', { name: 'Acme' })).status).toBe(201);
}

async function waitForCount(count: () => number, target: number) {
  for (let waited = 0; count() < target && waited < 5000; waited += 20) await Bun.sleep(20);
}

/** Wait for `count` attempts, then a little longer to catch any extra one. */
async function settle(hits: () => number, count: number) {
  await waitForCount(hits, count);
  await Bun.sleep(300);
}

describe('webhook retry options', () => {
  it('records one failure after all configured retries and lets callers inspect and clear it', async () => {
    const receiver = await failingReceiver();
    const emulator = await createEmulator({ port: 0, webhookRetryConfig: { maxRetries: 2, maxDelayMs: 10 } });
    try {
      await triggerDelivery(emulator, receiver.url);
      await waitForCount(() => emulator.getDeadLetterQueue().length, 1);
      expect(receiver.hits()).toBe(3);
      const failures = emulator.getDeadLetterQueue();
      expect(failures).toEqual([
        {
          endpointId: expect.any(String),
          endpointUrl: receiver.url,
          eventId: expect.any(String),
          event: 'organization.created',
          error: expect.stringContaining('HTTP 500'),
        },
      ]);
      failures[0].event = 'changed';
      expect(emulator.getDeadLetterQueue()[0].event).toBe('organization.created');
      emulator.clearDeadLetterQueue();
      expect(emulator.getDeadLetterQueue()).toEqual([]);
    } finally {
      await emulator.close();
      await receiver.close();
    }
  });

  it('close() cancels a retry still waiting out its backoff', async () => {
    const receiver = await failingReceiver();
    const emulator = await createEmulator({ port: 0, webhookRetryConfig: { initialDelayMs: 1000, maxDelayMs: 1000 } });
    try {
      await triggerDelivery(emulator, receiver.url);
      await waitForCount(receiver.hits, 1);
      expect(receiver.hits()).toBe(1);
    } finally {
      await emulator.close();
    }
    // Without the cancel, the first retry would land 1 s after the first attempt.
    await Bun.sleep(1500);
    expect(receiver.hits()).toBe(1);
    await receiver.close();
  });

  it('reset() cancels the retries of events from before the reset', async () => {
    const receiver = await failingReceiver();
    const emulator = await createEmulator({ port: 0, webhookRetryConfig: { initialDelayMs: 1000, maxDelayMs: 1000 } });
    try {
      await triggerDelivery(emulator, receiver.url);
      await waitForCount(receiver.hits, 1);
      emulator.reset();
      await Bun.sleep(1500);
      expect(receiver.hits()).toBe(1);
    } finally {
      await emulator.close();
      await receiver.close();
    }
  });

  it('close() refuses a delivery that an event emitted after it would start', async () => {
    const receiver = await failingReceiver();
    const emulator = await createEmulator({ port: 0, webhookRetryConfig: { maxRetries: 0 } });
    try {
      await triggerDelivery(emulator, receiver.url);
      await waitForCount(receiver.hits, 1);
    } finally {
      await emulator.close();
    }
    // As a request that the server finishes after close() started would: the insert emits organization.created.
    getWorkOSStore(emulator.store).organizations.insert({
      object: 'organization',
      name: 'Late',
      external_id: null,
      metadata: {},
      stripe_customer_id: null,
      allow_profiles_outside_organization: false,
      entitlements: [],
    });
    await Bun.sleep(300);
    expect(receiver.hits()).toBe(1);
    await receiver.close();
  });

  it('reset() clears failures and keeps delivering new events, and close() clears failures', async () => {
    const receiver = await failingReceiver();
    const emulator = await createEmulator({ port: 0, webhookRetryConfig: { maxRetries: 0 } });
    try {
      await triggerDelivery(emulator, receiver.url);
      await waitForCount(() => emulator.getDeadLetterQueue().length, 1);
      expect(emulator.getDeadLetterQueue()).toHaveLength(1);
      emulator.reset();
      expect(emulator.getDeadLetterQueue()).toEqual([]);
      // reset() drops the endpoint with the rest of the store, so register it again.
      await triggerDelivery(emulator, receiver.url);
      await waitForCount(() => emulator.getDeadLetterQueue().length, 1);
      expect(receiver.hits()).toBe(2);
      expect(emulator.getDeadLetterQueue()).toHaveLength(1);
    } finally {
      await emulator.close();
      await receiver.close();
    }
    expect(emulator.getDeadLetterQueue()).toEqual([]);
  });

  it.each([{ maxRetries: -1 }, { maxRetries: 1.5 }, { maxDelayMs: 2_147_483_648 }, { backoffMultiplier: 0.5 }])(
    'refuses %p',
    async (webhookRetryConfig) => {
      await expect(createEmulator({ port: 0, webhookRetryConfig })).rejects.toThrow(RangeError);
    },
  );
});

describe('webhook retry flags', () => {
  it('reads the flags', async () => {
    const receiver = await failingReceiver();
    try {
      await withCli(['--webhook-max-retries', '1', '--webhook-max-retry-delay-ms=10'], {}, async (startup) => {
        await triggerDelivery(startup, receiver.url);
        await settle(receiver.hits, 2);
        expect(receiver.hits()).toBe(2);
      });
    } finally {
      await receiver.close();
    }
  }, 20000);

  it('reads the environment variables', async () => {
    const receiver = await failingReceiver();
    try {
      await withCli(
        [],
        { WORKOS_EMULATE_WEBHOOK_MAX_RETRIES: '2', WORKOS_EMULATE_WEBHOOK_MAX_RETRY_DELAY_MS: '10' },
        async (startup) => {
          await triggerDelivery(startup, receiver.url);
          await settle(receiver.hits, 3);
          expect(receiver.hits()).toBe(3);
        },
      );
    } finally {
      await receiver.close();
    }
  }, 20000);

  it('prefers the flag over the environment', async () => {
    const receiver = await failingReceiver();
    try {
      await withCli(
        ['--webhook-max-retries', '0'],
        { WORKOS_EMULATE_WEBHOOK_MAX_RETRIES: '3', WORKOS_EMULATE_WEBHOOK_MAX_RETRY_DELAY_MS: '10' },
        async (startup) => {
          await triggerDelivery(startup, receiver.url);
          await settle(receiver.hits, 1);
          expect(receiver.hits()).toBe(1);
        },
      );
    } finally {
      await receiver.close();
    }
  }, 20000);

  it.each([
    ['--webhook-max-retries', '-1'],
    ['--webhook-max-retries', 'abc'],
    ['--webhook-max-retry-delay-ms', '1.5'],
    ['--webhook-max-retry-delay-ms', '2147483648'],
  ])(
    'exits rather than start with %s %s',
    async (flag, value) => {
      const { exitCode, stderr } = await runCli([flag, value]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain(`Invalid ${flag}: ${value}`);
    },
    20000,
  );

  it('exits rather than start with an invalid environment value', async () => {
    const { exitCode, stderr } = await runCli([], { WORKOS_EMULATE_WEBHOOK_MAX_RETRIES: '-2' });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Invalid WORKOS_EMULATE_WEBHOOK_MAX_RETRIES: -2');
  }, 20000);
});
