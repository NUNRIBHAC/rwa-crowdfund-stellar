import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCommunityStore } from '../src/community-store.js';
import { CommunityService } from '../src/community.js';
import { createCommunityRouter } from '../src/community-routes.js';
import { createChallenge, verifyChallenge } from '../src/accounts.js';

// Regression: GET /api/account/holdings used to be a public route keyed by an
// ?actor= query param, so any caller could read any wallet's positions. It is
// now a session-scoped private route: the wallet comes from the authenticated
// session, query params are refused, and email/social identities (no proved
// wallet ownership) are refused.
test('holdings is private, wallet-session scoped, cookie compatible and fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-holdings-'));
  const store = new FileCommunityStore(join(dir, 'accounts.json'));
  const wallet = Keypair.random();
  const challenge = await createChallenge(store, wallet.publicKey());
  const login = await verifyChallenge(store, wallet.publicKey(), Buffer.from(wallet.signMessage(challenge.message)).toString('base64'));
  const calls: string[] = [];
  let fail = false;
  const app = express();
  app.use(
    createCommunityRouter({
      service: new CommunityService(store),
      requireAdmin: (_q, r) => {
        r.sendStatus(403);
      },
      accountHoldings: async (actor) => {
        if (fail) throw Error('PRIVATE-HOLDINGS-DIAGNOSTIC');
        calls.push(actor);
        return {
          holdings: [
            {
              campaignId: 'synthetic-private',
              position: '1.0000000',
              positionSource: 'journal-intended',
              basisPoints: 100,
              registerComplete: true,
              basisMixed: false,
            },
          ],
          unavailable: ['synthetic-gap'],
        };
      },
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/account/holdings`;
  const headers = { authorization: `Bearer ${login.token}` };
  try {
    // No session at all: refused before any provider work, with or without the
    // old query param.
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(base + '?actor=' + wallet.publicKey())).status, 401);
    assert.deepEqual(calls, []);

    // A session can never name a different wallet through the query string.
    assert.equal((await fetch(base + '?actor=' + Keypair.random().publicKey(), { headers })).status, 400);
    assert.deepEqual(calls, []);

    // The session's own key is the only wallet read, and the payload keeps the
    // honest "unavailable" list instead of coercing a failed register to zero.
    const own = await fetch(base, { headers });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('cache-control'), 'no-store');
    assert.equal(own.headers.get('x-content-type-options'), 'nosniff');
    const body = (await own.json()) as {
      holdings: { campaignId: string }[];
      unavailable: string[];
      semantics: string;
      network: string;
      productionEligible: boolean;
    };
    assert.equal(body.holdings[0].campaignId, 'synthetic-private');
    assert.deepEqual(body.unavailable, ['synthetic-gap']);
    assert.equal(typeof body.semantics, 'string');
    assert.equal(typeof body.network, 'string');
    assert.equal(body.productionEligible, false);
    assert.deepEqual(calls, [wallet.publicKey()]);

    // httpOnly cookie transport reaches the same wallet-scoped read.
    const viaCookie = await fetch(base, { headers: { cookie: `__Host-blockallisto-session=${login.token}`, 'x-community-session': 'cookie' } });
    assert.equal(viaCookie.status, 200);
    assert.deepEqual(calls, [wallet.publicKey(), wallet.publicKey()]);

    // A second wallet session reads its own key, never the first one's.
    const other = Keypair.random();
    const otherChallenge = await createChallenge(store, other.publicKey());
    const otherLogin = await verifyChallenge(store, other.publicKey(), Buffer.from(other.signMessage(otherChallenge.message)).toString('base64'));
    const otherRead = await fetch(base, { headers: { authorization: `Bearer ${otherLogin.token}` } });
    assert.equal(otherRead.status, 200);
    assert.equal(calls.at(-1), other.publicKey());
    calls.pop();

    // A failing provider answers 503 with no diagnostics and no partial data.
    fail = true;
    const failed = await fetch(base, { headers });
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { code: 'API_UNAVAILABLE' });
    fail = false;

    // Email/social identities have no proved wallet ownership: refused.
    for (const authMethod of ['email', 'social'] as const) {
      await store.change((state) => {
        state.accounts[wallet.publicKey()].authMethod = authMethod;
      });
      assert.equal((await fetch(base, { headers })).status, 403);
    }
    assert.equal(calls.length, 2);

    // An expired session is unauthenticated, not a stale read.
    await store.change((state) => {
      delete state.accounts[wallet.publicKey()].authMethod;
      for (const session of Object.values(state.sessions)) session.expiresAt = Date.now() - 1;
    });
    assert.equal((await fetch(base, { headers })).status, 401);
    assert.equal(calls.length, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('holdings answers 503 when the provider is not wired (never a guess)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-holdings-unwired-'));
  const store = new FileCommunityStore(join(dir, 'accounts.json'));
  const wallet = Keypair.random();
  const challenge = await createChallenge(store, wallet.publicKey());
  const login = await verifyChallenge(store, wallet.publicKey(), Buffer.from(wallet.signMessage(challenge.message)).toString('base64'));
  const app = express();
  app.use(
    createCommunityRouter({
      service: new CommunityService(store),
      requireAdmin: (_q, r) => {
        r.sendStatus(403);
      },
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/account/holdings`;
  try {
    const res = await fetch(base, { headers: { authorization: `Bearer ${login.token}` } });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { code: 'API_UNAVAILABLE' });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    rmSync(dir, { recursive: true, force: true });
  }
});
