import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import express from 'express';
import { createChallenge, logout, verifyChallenge } from '../src/accounts.js';
import { createCommunityTestDirectory } from '../src/test-storage-guard.js';
import { FileCommunityStore } from '../src/community-store.js';
import { foundingPool, applyFoundingMigrations } from '../src/founding-db.js';
import { MAIL_LOCALES } from '../src/email-templates.js';
import { createFoundingRouter } from '../src/founding-routes.js';
import { pruneFoundingInterests } from '../src/founding-interests.js';

const url = process.env.FOUNDING_TEST_DATABASE_URL;
assert.ok(url, 'FOUNDING_TEST_DATABASE_URL must be an explicitly disposable local Postgres database');
const namespace = 'founding_test_' + randomBytes(6).toString('hex');
const control = foundingPool(url);
const dsn = new URL(url);
dsn.searchParams.set('options', `-c search_path=${namespace},public`);
const db = foundingPool(dsn.href);
const now = Date.now();
const env = {
  DEPLOYMENT_ENV: 'test',
  interest_list_enabled: '1',
  versioned_offer_enabled: '1',
  FOUNDING_INTEREST_SECRET: randomBytes(32).toString('hex'),
  FOUNDING_INTEREST_REVIEWED_CONSENT_VERSION: 'synthetic-test-v1',
  FOUNDING_INTEREST_RETENTION_DAYS: '7',
};
const root = createCommunityTestDirectory();
const store = new FileCommunityStore(join(root, 'community.json'));
const sent: Array<{ to: string; subject: string; text: string }> = [];
let mailOutage = false;
let time = now;
const app = express().use(express.json());
app.use(
  createFoundingRouter({
    env,
    pool: () => db,
    community: async () => store,
    clientIp: () => '127.0.0.1',
    canMail: (email) => email.endsWith('@synthetic.example'),
    clock: () => time,
    mail: () => async (msg) => {
      if (mailOutage) throw new Error('synthetic mail failure');
      sent.push(msg);
    },
  }),
);
const srv = app.listen(0, '127.0.0.1');
const path = '/api/founding-campaign';
const adminPath = '/api/admin';
const run = (target: string, method = 'GET', body?: unknown, token?: string) =>
  fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${target}`, {
    method,
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const registration = (email: string, fields: object = {}) => ({
  email,
  recognition: 'anonymous',
  locale: 'pt',
  consent: true,
  consentVersion: 'synthetic-test-v1',
  ...fields,
});
const load = (id: string) => readFile(new URL(`../migrations/${id}.sql`, import.meta.url), 'utf8');
const assertStatus = async (r: Response, status: number, code?: string) => {
  assert.equal(r.status, status, await r.clone().text());
  if (code) assert.equal((await r.json()).code, code);
};
async function login(role?: string) {
  const keypair = Keypair.random();
  const acct = keypair.publicKey();
  const { message } = await createChallenge(store, acct);
  const { token } = await verifyChallenge(store, acct, Buffer.from(keypair.signMessage(message)).toString('base64'));
  const id = randomUUID();
  if (role) await db.query('INSERT INTO founding_user_refs(id, account_key, role) VALUES($1,$2,$3)', [id, acct, role]);
  return { token, id };
}
let admin: Awaited<ReturnType<typeof login>>;
let operator: Awaited<ReturnType<typeof login>>;
let reviewer: Awaited<ReturnType<typeof login>>;
let viewer: Awaited<ReturnType<typeof login>>;
const support = async () => (await run(`${path}/support-status`)).json();
const send = async (name: string, fields: object = {}) => {
  const email = `${name}@synthetic.example`;
  await assertStatus(await run(`${path}/interest`, 'POST', registration(email, fields)), 202);
  return {
    email,
    code: sent
      .findLast((x) => x.to === email)!
      .text.split('\n')
      .at(-1)!,
  };
};

before(async () => {
  await control.query(`CREATE SCHEMA ${namespace}`);
  await applyFoundingMigrations(db, load);
  await applyFoundingMigrations(db, load);
  [admin, operator, reviewer, viewer] = await Promise.all([login('admin'), login('operator'), login('compliance_reviewer'), login()]);
});
after(async () => {
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  await db.end();
  await control.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
  await control.end();
  await rm(root, { force: true, recursive: true });
});

test('versioned migrations are idempotent and no legacy tables are introduced', async () => {
  const { rows } = await db.query('SELECT id FROM founding_schema_migrations ORDER BY id');
  assert.deepEqual(
    rows.map((row) => row.id),
    ['001-founding-interests', '002-versioned-offers'],
  );
  const fieldNames = await db.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2', [
    namespace,
    'founding_interests',
  ]);
  assert.ok(fieldNames.rows.every(({ column_name }) => !/ip_address|inferred_locale/.test(column_name)));
});

test('M7 public HTTP flow: consent, no pending count, concurrent duplicate, verify, withdraw, off and production gates', async () => {
  assert.deepEqual(await support(), { status: 'available', verifiedCount: 0 });
  await assertStatus(await run(`${path}/interest`, 'POST', registration('nobody@synthetic.example', { consent: false })), 400, 'invalid_input');
  await assertStatus(
    await run(`${path}/interest`, 'POST', registration('nobody@synthetic.example', { consentVersion: 'old' })),
    409,
    'consent_version_changed',
  );
  await assertStatus(await run(`${path}/interest`, 'POST', registration('filtered@unapproved.example')), 202);
  assert.equal(sent.length, 0);
  const email = 'duplicate@synthetic.example';
  const replies = await Promise.all([run(`${path}/interest`, 'POST', registration(email)), run(`${path}/interest`, 'POST', registration(email.toUpperCase()))]);
  assert.deepEqual(await Promise.all(replies.map((r) => r.json())), [{ status: 'verification-requested' }, { status: 'verification-requested' }]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /confirme o seu email/);
  assert.deepEqual(await support(), { status: 'available', verifiedCount: 0 });
  const code = sent[0].text.split('\n').at(-1)!;
  await assertStatus(await run(`${path}/interest/verify`, 'POST', { email, code: code === '000000' ? '111111' : '000000' }), 400, 'invalid_or_expired_code');
  const verified = await run(`${path}/interest/verify`, 'POST', { email, code });
  await assertStatus(verified, 200);
  const { status, withdrawalToken } = await verified.json();
  assert.equal(status, 'verified');
  assert.ok(!withdrawalToken.includes(email));
  await assertStatus(await run(`${path}/interest/verify`, 'POST', { email, code }), 400, 'invalid_or_expired_code');
  assert.deepEqual(await support(), { status: 'available', verifiedCount: 1 });
  const rejected = withdrawalToken.slice(0, -1) + (withdrawalToken.endsWith('0') ? '1' : '0');
  await assertStatus(await run(`${path}/interest/withdraw`, 'POST', { token: rejected }), 400, 'invalid_or_expired_token');
  await assertStatus(await run(`${path}/interest/withdraw`, 'POST', { token: withdrawalToken }), 200);
  await assertStatus(await run(`${path}/interest/withdraw`, 'POST', { token: withdrawalToken }), 200);
  assert.deepEqual(await support(), { status: 'available', verifiedCount: 0 });
  const { rows } = await db.query('SELECT email,locale,withdrawn_at FROM founding_interests');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].email, null);
  assert.equal(rows[0].locale, null);
  assert.ok(rows[0].withdrawn_at);
  env.interest_list_enabled = '0';
  assert.deepEqual(await support(), { status: 'unavailable' });
  await assertStatus(await run(`${path}/interest/verify`, 'POST', { email, code }), 503, 'feature_unavailable');
  env.interest_list_enabled = '1';
  env.DEPLOYMENT_ENV = 'production';
  assert.deepEqual(await support(), { status: 'unavailable' });
  await assertStatus(await run(`${adminPath}/campaigns`, 'GET', undefined, admin.token), 503, 'feature_unavailable');
  env.DEPLOYMENT_ENV = 'test';
});

test('M7 limits, no stored PII after mail failure, retention is audited and continues when off', async () => {
  const active = await send('limits');
  for (let i = 0; i < 5; i++)
    await assertStatus(
      await run(`${path}/interest/verify`, 'POST', { ...active, code: active.code === '000000' ? '111111' : '000000' }),
      400,
      'invalid_or_expired_code',
    );
  await assertStatus(await run(`${path}/interest/verify`, 'POST', active), 400, 'invalid_or_expired_code');
  const expired = await send('expired');
  time += 16 * 60_000;
  await assertStatus(await run(`${path}/interest/verify`, 'POST', expired), 400, 'invalid_or_expired_code');
  mailOutage = true;
  await assertStatus(await run(`${path}/interest`, 'POST', registration('undelivered@synthetic.example')), 503, 'email_unavailable');
  assert.equal((await db.query('SELECT 1 FROM founding_interests WHERE email = $1', ['undelivered@synthetic.example'])).rowCount, 0);
  mailOutage = false;
  env.interest_list_enabled = '0';
  assert.equal(await pruneFoundingInterests(db, now + 8 * 86_400_000), 3);
  assert.deepEqual(await support(), { status: 'unavailable' });
  assert.ok((await db.query("SELECT 1 FROM audit_logs WHERE action = 'founding_interest.retention' AND row_count = 3")).rowCount);
  env.interest_list_enabled = '1';
});

test('M7 RBAC, bounded pagination and filters, safe CSV, audited delete and anonymize with real session revocation', async () => {
  const endpoint = `${adminPath}/founding-interests`;
  await assertStatus(await run(endpoint), 401, 'unauthorized');
  await assertStatus(await run(endpoint, 'GET', undefined, viewer.token), 403, 'forbidden');
  await assertStatus(await run(endpoint, 'GET', undefined, reviewer.token), 403, 'forbidden');
  const contact = await send('operator', { displayName: '=EXAMPLE()', recognition: 'named' });
  const other = await send('other', { locale: 'ar' });
  for (const input of [contact, other]) await assertStatus(await run(`${path}/interest/verify`, 'POST', input), 200);
  const first = await (await run(`${endpoint}?status=verified&limit=1`, 'GET', undefined, operator.token)).json();
  assert.equal(first.interests.length, 1);
  assert.ok(first.nextBefore);
  const second = await (
    await run(`${endpoint}?status=verified&limit=1&before=${encodeURIComponent(first.nextBefore)}`, 'GET', undefined, operator.token)
  ).json();
  assert.equal(second.interests.length, 1);
  assert.notEqual(second.interests[0].id, first.interests[0].id);
  assert.equal(second.nextBefore, null);
  const filtered = await (await run(`${endpoint}?locale=pt&recognition=named`, 'GET', undefined, operator.token)).json();
  assert.equal(filtered.interests.length, 1);
  assert.equal(filtered.interests[0].email, contact.email);
  assert.ok(!('verification_code_hash' in filtered.interests[0]));
  await assertStatus(await run(`${endpoint}.csv`, 'GET', undefined, operator.token), 403, 'forbidden');
  const csv = await run(`${endpoint}.csv?locale=pt`, 'GET', undefined, admin.token);
  assert.match(csv.headers.get('content-type')!, /^text\/csv/);
  assert.match(csv.headers.get('content-disposition')!, /founding-interests\.csv/);
  assert.match(await csv.text(), /"'=EXAMPLE\(\)"/);
  const id = filtered.interests[0].id;
  await assertStatus(await run(`${endpoint}/${id}?mode=delete`, 'DELETE', undefined, operator.token), 403, 'forbidden');
  await assertStatus(await run(`${endpoint}/${id}`, 'DELETE', undefined, admin.token), 204);
  const erased = await (await run(`${endpoint}?status=withdrawn`, 'GET', undefined, operator.token)).json();
  assert.equal(erased.interests[0].email, null);
  await assertStatus(await run(`${endpoint}/${id}?mode=delete`, 'DELETE', undefined, admin.token), 204);
  await assertStatus(await run(`${endpoint}/${id}?mode=delete`, 'DELETE', undefined, admin.token), 404, 'interest_not_found');
  const { rows } = await db.query(
    "SELECT action,actor_id FROM audit_logs WHERE action IN ('founding_interest.export','founding_interest.anonymize','founding_interest.delete') ORDER BY id",
  );
  assert.deepEqual(
    rows.map((row) => [row.action, row.actor_id]),
    ['export', 'anonymize', 'delete'].map((action) => [`founding_interest.${action}`, admin.id]),
  );
  await logout(store, `Bearer ${operator.token}`);
  await assertStatus(await run(endpoint, 'GET', undefined, operator.token), 401, 'unauthorized');
});

const campaign = randomUUID();
const offer = randomUUID();
const unapproved = randomUUID();
const draftDocs = MAIL_LOCALES.map((locale) => ({ id: randomUUID(), locale }));

test('M9 separate flag, role separation, synthetic published snapshot, immutability and atomic audit', async () => {
  await db.query('INSERT INTO founding_offer_campaigns(id,label) VALUES($1,$2)', [campaign, 'Synthetic offer test']);
  const translations = Object.fromEntries(MAIL_LOCALES.map((locale) => [locale, { title: `Fixture ${locale}`, summary: 'Synthetic only' }]));
  await db.query(
    `INSERT INTO offer_versions(id,campaign_id,version,authored_by,terms,translations,approved_by,approved_at)
    VALUES($1,$2,1,$3,'{}',$4,$5,statement_timestamp()),($6,$2,2,$3,'{}',$4,NULL,NULL)`,
    [offer, campaign, admin.id, translations, reviewer.id, unapproved],
  );
  for (const d of draftDocs)
    await db.query(
      `INSERT INTO kiis_documents (id,offer_version_id,version,locale,authored_by,title,file_url,sha256)
    VALUES($1,$2,1,$3,$4,'Synthetic KIIS','https://fixture.invalid/kiis.pdf',repeat('c',64))`,
      [d.id, offer, d.locale, d.locale === 'pt' ? reviewer.id : admin.id],
    );
  env.versioned_offer_enabled = '0';
  await assertStatus(await run(`${adminPath}/campaigns`, 'GET', undefined, admin.token), 503, 'feature_unavailable');
  env.versioned_offer_enabled = '1';
  await assertStatus(await run(`${adminPath}/campaigns`, 'GET', undefined, viewer.token), 403, 'forbidden');
  const listed = await (await run(`${adminPath}/campaigns`, 'GET', undefined, admin.token)).json();
  assert.deepEqual(
    listed.campaigns.map((c: { id: string }) => c.id),
    [campaign],
  );
  const view = `${adminPath}/campaigns/${campaign}`;
  const publish = `${view}/publish`;
  const approve = (id: string) => `${adminPath}/kiis/${id}/approve`;
  await assertStatus(await run(publish, 'POST', { offerVersionId: unapproved }, reviewer.token), 403, 'forbidden');
  await assertStatus(await run(publish, 'POST', { offerVersionId: unapproved }, admin.token), 409, 'offer_approval_required');
  await assertStatus(await run(publish, 'POST', { offerVersionId: offer }, admin.token), 409, 'kiis_approval_required');
  await assertStatus(await run(approve(draftDocs[0].id), 'POST', {}, admin.token), 403, 'forbidden');
  const own = draftDocs.find((d) => d.locale === 'pt')!;
  await assertStatus(await run(approve(own.id), 'POST', {}, reviewer.token), 403, 'kiis_self_approval_forbidden');
  const otherReviewer = await login('compliance_reviewer');
  for (const doc of draftDocs) await assertStatus(await run(approve(doc.id), 'POST', {}, doc.id === own.id ? otherReviewer.token : reviewer.token), 200);
  const pubs = await Promise.all([run(publish, 'POST', { offerVersionId: offer }, admin.token), run(publish, 'POST', { offerVersionId: offer }, admin.token)]);
  const [a, b] = await Promise.all(pubs.map((r) => r.json()));
  assert.equal(a.status, 'published', JSON.stringify(a));
  assert.deepEqual(a, b);
  const found = await (await run(view, 'GET', undefined, reviewer.token)).json();
  const saved = found.versions.find((v: { id: string }) => v.id === offer);
  assert.equal(saved.kiis.filter((d: { publishedSnapshot: boolean }) => d.publishedSnapshot).length, 11);
  await assert.rejects(db.query('UPDATE offer_versions SET terms = \'{"changed":true}\' WHERE id = $1', [offer]), /immutable/);
  await assert.rejects(db.query('DELETE FROM kiis_documents WHERE id = $1', [draftDocs[0].id]), /immutable/);
  await assert.rejects(db.query('DELETE FROM offer_published_kiis WHERE offer_version_id = $1', [offer]), /immutable/);
  const { rows } = await db.query(
    "SELECT action,count(*)::int FROM audit_logs WHERE action LIKE 'founding_offer.%' OR action LIKE 'founding_kiis.%' GROUP BY action ORDER BY action",
  );
  assert.deepEqual(rows, [
    { action: 'founding_kiis.approve', count: 11 },
    { action: 'founding_offer.publish', count: 1 },
  ]);
});
