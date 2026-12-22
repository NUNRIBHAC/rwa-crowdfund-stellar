import test from 'node:test';
import assert from 'node:assert/strict';
import { communityServiceFromEnv, createCommunityServiceFactory } from '../src/community-routes.js';
import { FileCommunityStore, type CommunityStore } from '../src/community-store.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('concurrent and later callers share one store/service with no automatic test timers', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'community-singleton-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new FileCommunityStore(path.join(dir, 'community.json'));
  let creates = 0;
  let timers = 0;
  t.mock.method(globalThis, 'setInterval', () => {
    timers++;
    return { unref() {} } as ReturnType<typeof setInterval>;
  });
  const factory = createCommunityServiceFactory(async () => {
    creates++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return store;
  });
  const calls = await Promise.all(Array.from({ length: 20 }, () => factory()));
  assert.ok(calls.every((service) => service === calls[0]));
  assert.equal(await factory(), calls[0]);
  assert.equal(creates, 1);
  assert.equal(timers, 0);
});

test('failed initialization closes its owned store, backs off, and can recover', async () => {
  let now = 1;
  let creates = 0;
  let closes = 0;
  const broken = {
    change: async () => {
      throw new Error('synthetic initialization failure');
    },
    close: async () => {
      closes++;
    },
  } as unknown as CommunityStore;
  const factory = createCommunityServiceFactory(
    async () => {
      creates++;
      return broken;
    },
    { now: () => now, retryMs: 60_000 },
  );
  await assert.rejects(factory(), /synthetic initialization failure/);
  await assert.rejects(factory(), /synthetic initialization failure/);
  assert.equal(creates, 1);
  assert.equal(closes, 1);
  now += 60_000;
  await assert.rejects(factory(), /synthetic initialization failure/);
  assert.equal(creates, 2);
  assert.equal(closes, 2);
});

test('explicit injected stores stay isolated and retain caller-owned lifecycle', async () => {
  let closes = 0;
  const store = {
    change: async () => {
      throw new Error('synthetic failure');
    },
    close: async () => {
      closes++;
    },
  } as unknown as CommunityStore;
  await assert.rejects(communityServiceFromEnv({ store, startTimers: false }), /synthetic failure/);
  assert.equal(closes, 0);
});

test('Postgres store disposal releases its own pool', async () => {
  const { PostgresCommunityStore } = await import('../src/community-store.js');
  let ends = 0;
  const store = new PostgresCommunityStore({
    query: async () => ({ rows: [] }),
    end: async () => {
      ends++;
    },
  });
  await store.read();
  await store.close();
  assert.equal(ends, 1);
});

const DAY_MS = 24 * 60 * 60 * 1000;
async function seedRetentionTickets(t: import('node:test').TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'community-retention-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new FileCommunityStore(path.join(dir, 'community.json'));
  const now = Date.now();
  await store.change((state) => {
    for (const [id, age] of [
      ['recent', 60_000],
      ['older', 2 * DAY_MS],
      ['expired', 91 * DAY_MS],
    ] as const) {
      state.tickets[id] = {
        id,
        kind: 'support',
        publicKey: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        subject: 'Synthetic test ticket',
        body: 'Synthetic test ticket',
        status: 'open',
        createdAt: now - age,
        closedAt: null,
      };
    }
    return null;
  });
  return store;
}

for (const value of ['', ' ', '0', '-1', '2.5', 'not-a-number', '1e2', '9007199254740992']) {
  test(`invalid COMMUNITY_RETENTION_DAYS ${JSON.stringify(value)} prevents startup pruning`, async (t) => {
    const previous = process.env.COMMUNITY_RETENTION_DAYS;
    t.after(() => {
      if (previous === undefined) delete process.env.COMMUNITY_RETENTION_DAYS;
      else process.env.COMMUNITY_RETENTION_DAYS = previous;
    });
    process.env.COMMUNITY_RETENTION_DAYS = value;
    const store = await seedRetentionTickets(t);
    await assert.rejects(communityServiceFromEnv({ store, startTimers: false }), /COMMUNITY_RETENTION_DAYS must be a positive integer/);
    assert.deepEqual(Object.keys((await store.read()).tickets).sort(), ['expired', 'older', 'recent']);
  });
}

for (const value of [undefined, ' 1 ']) {
  test(`COMMUNITY_RETENTION_DAYS ${JSON.stringify(value)} uses the expected valid retention window`, async (t) => {
    const previous = process.env.COMMUNITY_RETENTION_DAYS;
    t.after(() => {
      if (previous === undefined) delete process.env.COMMUNITY_RETENTION_DAYS;
      else process.env.COMMUNITY_RETENTION_DAYS = previous;
    });
    if (value === undefined) delete process.env.COMMUNITY_RETENTION_DAYS;
    else process.env.COMMUNITY_RETENTION_DAYS = value;
    const store = await seedRetentionTickets(t);
    await communityServiceFromEnv({ store, startTimers: false });
    assert.deepEqual(Object.keys((await store.read()).tickets).sort(), value === undefined ? ['older', 'recent'] : ['recent']);
  });
}
