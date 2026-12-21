import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { parse } from 'yaml';
import { createFoundingRouter, type FoundingRouteDeps } from '../src/founding-routes.js';
import { foundingInterestPolicy, FoundingInterestLimiter, interestRegistration, interestVerification } from '../src/founding-interests.js';
import { MAIL_LOCALES } from '../src/email-templates.js';
import { foundingVerificationCopy } from '../src/founding-copy.js';

const lookup = (where: string) => parse(readFileSync(new URL(`../../portal/${where}/openapi.yaml`, import.meta.url), 'utf8'));
const publicContract = lookup('static');
const internalContract = lookup('docs-internal');
const publicRoot = '/api/founding-campaign';
const internalRoot = '/api/admin';
const routes = [
  ['post', `${publicRoot}/interest`, 'registerFoundingInterest', '202', []],
  ['post', `${publicRoot}/interest/verify`, 'verifyFoundingInterest', '200', []],
  ['post', `${publicRoot}/interest/withdraw`, 'withdrawFoundingInterest', '200', []],
  ['get', `${publicRoot}/support-status`, 'getFoundingSupportStatus', '200', []],
  ['get', `${internalRoot}/founding-interests`, 'listFoundingInterests', '200', ['admin', 'operator']],
  ['get', `${internalRoot}/founding-interests.csv`, 'exportFoundingInterests', '200', ['admin']],
  ['delete', `${internalRoot}/founding-interests/{id}`, 'eraseFoundingInterest', '204', ['admin']],
  ['get', `${internalRoot}/campaigns`, 'listFoundingCampaigns', '200', ['admin', 'compliance_reviewer']],
  ['get', `${internalRoot}/campaigns/{id}`, 'readFoundingCampaign', '200', ['admin', 'compliance_reviewer']],
  ['post', `${internalRoot}/campaigns/{id}/publish`, 'publishFoundingCampaign', '200', ['admin']],
  ['post', `${internalRoot}/kiis/{id}/approve`, 'approveFoundingKiis', '200', ['compliance_reviewer']],
] as const;
const deps: FoundingRouteDeps = {
  env: {},
  pool: () => null,
  community: async () => assert.fail('community should not be opened'),
  mail: () => null,
  canMail: () => false,
};
const localEnv = {
  DEPLOYMENT_ENV: 'test',
  interest_list_enabled: '1',
  versioned_offer_enabled: '1',
  FOUNDING_INTEREST_SECRET: randomBytes(32).toString('hex'),
  FOUNDING_INTEREST_REVIEWED_CONSENT_VERSION: 'test-v1',
  FOUNDING_INTEREST_RETENTION_DAYS: '7',
};
let localhostOnly = 'http://127.0.0.1';
async function withServer(router: ReturnType<typeof createFoundingRouter>, run: () => Promise<void>) {
  const srv = express().use(express.json()).use(router).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  localhostOnly = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    await run();
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

const bodySchema = (method: string, path: string) => internalContract.paths[path][method].requestBody.content['application/json'].schema;

test('D071: the nine requested operations and two supporting operations match public/private methods and auth', async () => {
  let accessedDb = false;
  const router = createFoundingRouter({
    ...deps,
    pool: () => {
      accessedDb = true;
      return null;
    },
  });
  await withServer(router, async () => {
    for (const [method, path, id, success, roles] of routes) {
      const contract = internalContract.paths[path]?.[method];
      assert.equal(contract?.operationId, id, `${method} ${path}`);
      assert.ok(contract.responses[success]);
      if (!roles.length) {
        assert.deepEqual(publicContract.paths[path]?.[method], contract);
        assert.deepEqual(contract.security, []);
      } else {
        assert.equal(publicContract.paths[path], undefined);
        assert.deepEqual(contract.security, [{ sessionAuth: [] }]);
        assert.deepEqual(contract['x-required-roles'], roles);
      }
      const expected = id === 'getFoundingSupportStatus' ? 200 : 503;
      const concrete = path.replace('{id}', '41e116ae-5282-4507-83bb-1d4fda49a2ab');
      const response = await fetch(localhostOnly + concrete, { method });
      assert.equal(response.status, expected, `${method} ${concrete}`);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), expected === 200 ? { status: 'unavailable' } : { code: 'feature_unavailable' });
    }
  });
  assert.equal(accessedDb, false);
});

test('D071: request schema matches public verification, explicit locale/opt-in, version binding and CSV contract', () => {
  const reg = bodySchema('post', `${publicRoot}/interest`);
  const verify = bodySchema('post', `${publicRoot}/interest/verify`);
  assert.deepEqual(reg.required, ['email', 'recognition', 'locale', 'consent', 'consentVersion']);
  assert.deepEqual(reg.properties.locale.enum, MAIL_LOCALES);
  assert.deepEqual(reg.properties.consent.enum, [true]);
  const input = {
    email: ' Synthetic@fixture.example ',
    recognition: 'named',
    displayName: 'Synthetic fixture',
    locale: 'ar',
    consent: true,
    consentVersion: 'v1',
  };
  assert.equal(interestRegistration.parse(input).email, 'synthetic@fixture.example');
  for (const variation of [
    { consent: false },
    { locale: 'en-US' },
    { recognition: 'anonymous' },
    { displayName: undefined },
    { ip: 'not-stored' },
    { displayName: '\ncontrol\tvalue' },
  ]) {
    assert.equal(interestRegistration.safeParse({ ...input, ...variation }).success, false);
  }
  assert.equal(verify.additionalProperties, false);
  assert.deepEqual(verify.required, ['email', 'code']);
  const rule = new RegExp(verify.properties.code.pattern);
  for (const code of ['000001', '123456', '12345', 'invalid', '0000000'])
    assert.equal(interestVerification.safeParse({ email: 'test@fixture.example', code }).success, rule.test(code));
  const pub = bodySchema('post', `${internalRoot}/campaigns/{id}/publish`);
  assert.deepEqual(pub.required, ['offerVersionId']);
  assert.equal(pub.properties.offerVersionId.format, 'uuid');
  assert.ok(internalContract.paths[`${internalRoot}/founding-interests.csv`].get.responses['200'].content['text/csv']);
});

test('on without required infrastructure or reviewed policy returns unavailable, without leaking backend diagnostics', async () => {
  await withServer(createFoundingRouter({ ...deps, env: localEnv }), async () => {
    const status = await fetch(localhostOnly + `${publicRoot}/support-status`);
    assert.equal(status.status, 503);
    assert.deepEqual(await status.json(), { status: 'unavailable' });
    const init = { method: 'POST', headers: { 'content-type': 'application/json' } };
    const noJson = await fetch(localhostOnly + `${publicRoot}/interest/verify`, { method: 'POST' });
    assert.equal(noJson.status, 415);
    const invalid = await fetch(localhostOnly + `${publicRoot}/interest/verify`, { ...init, body: JSON.stringify({ code: '123456' }) });
    assert.equal(invalid.status, 400);
    const noDatabase = await fetch(localhostOnly + `${publicRoot}/interest/verify`, {
      ...init,
      body: JSON.stringify({ email: 'test@fixture.example', code: '123456' }),
    });
    assert.equal(noDatabase.status, 503);
    const mail = await fetch(localhostOnly + `${publicRoot}/interest`, {
      ...init,
      body: JSON.stringify({ email: 'test@fixture.example', recognition: 'anonymous', locale: 'en', consent: true, consentVersion: 'test-v1' }),
    });
    assert.equal(mail.status, 503);
    assert.deepEqual(await mail.json(), { code: 'email_unavailable' });
  });
});

test('flags require a valid reviewed policy; no inferred locale; mail copy present in all 11 locales', () => {
  assert.equal(foundingInterestPolicy({}), null);
  assert.equal(foundingInterestPolicy({ ...localEnv, FOUNDING_INTEREST_RETENTION_DAYS: '0' }), null);
  assert.equal(foundingInterestPolicy({ ...localEnv, FOUNDING_INTEREST_RETENTION_DAYS: '366' }), null);
  assert.equal(foundingInterestPolicy({ ...localEnv, FOUNDING_INTEREST_SECRET: 'wrong' }), null);
  assert.equal(foundingInterestPolicy({ ...localEnv, FOUNDING_INTEREST_REVIEWED_CONSENT_VERSION: 'not accepted' }), null);
  const policy = foundingInterestPolicy({ ...localEnv, FOUNDING_INTEREST_DISPOSABLE_DOMAINS: '  other.example , ' });
  assert.ok(policy?.disposableDomains.has('other.example'));
  assert.ok(policy?.disposableDomains.has('mailinator.com'));
  const langs = MAIL_LOCALES.map((lang) => foundingVerificationCopy(lang, '024578'));
  assert.equal(new Set(langs.map((mail) => mail.subject)).size, 11);
  assert.ok(langs.every((mail) => mail.text.endsWith('\n\n024578')));
});

test('email and IP rate limits are independent and reset only after their window', () => {
  let time = 0;
  const limiter = new FoundingInterestLimiter(() => time);
  for (let n = 0; n < 4; n++) limiter.check('register', String(n), 'synthetic@fixture.example');
  assert.throws(() => limiter.check('register', 'a-new-ip', 'synthetic@fixture.example'), /rate_limited/);
  for (let n = 0; n < 30; n++) limiter.check('verify', 'one-ip', `synthetic-${n}@fixture.example`);
  assert.throws(() => limiter.check('verify', 'one-ip', 'different@fixture.example'), /rate_limited/);
  limiter.check('withdraw', 'one-ip');
  time += 3_600_001;
  limiter.check('verify', 'one-ip', 'different@fixture.example');
  limiter.check('register', 'a-new-ip', 'synthetic@fixture.example');
});
