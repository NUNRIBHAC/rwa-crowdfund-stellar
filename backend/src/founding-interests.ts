import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Pool } from 'pg';
import { AuthError } from './accounts.js';
import { FoundingError } from './founding-access.js';
import { foundingTransaction, recordFoundingAudit } from './founding-db.js';
import { MAIL_LOCALES } from './email-templates.js';
import { foundingVerificationCopy } from './founding-copy.js';
import { RateLimiter } from './ratelimit.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const PENDING_TTL = DAY;
const CODE_TTL = 15 * 60_000;
const MAX_ATTEMPTS = 5;
const CSV_LIMIT = 10_000;
const uuid = z.uuid();
const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const interestRegistration = z
  .strictObject({
    email: emailSchema,
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^\p{C}]+$/u)
      .optional(),
    recognition: z.enum(['anonymous', 'named']),
    locale: z.enum(MAIL_LOCALES),
    consent: z.literal(true),
    consentVersion: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/),
  })
  .refine((body) => (body.recognition === 'anonymous' ? body.displayName === undefined : body.displayName !== undefined));
export const interestVerification = z.strictObject({ email: emailSchema, code: z.string().regex(/^\d{6}$/) });
export const interestWithdrawal = z.strictObject({ token: z.string().min(1).max(180) });
export const interestFilters = z.strictObject({
  status: z.enum(['verified', 'withdrawn']).optional(),
  locale: z.enum(MAIL_LOCALES).optional(),
  recognition: z.enum(['anonymous', 'named']).optional(),
});
export const interestList = interestFilters.extend({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .optional(),
  before: z
    .string()
    .max(100)
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\.[0-9a-f-]{36}$/)
    .optional(),
});
export const interestErase = z.strictObject({ mode: z.enum(['delete', 'anonymize']) });
export const foundingUuid = uuid;

type InterestPolicy = { key: Buffer; consentVersion: string; retentionDays: number; disposableDomains: ReadonlySet<string> };
const defaultDisposable = [
  'mailinator.com',
  'guerrillamail.com',
  'guerrillamail.net',
  '10minutemail.com',
  'tempmail.com',
  'yopmail.com',
  'trashmail.com',
  'sharklasers.com',
];

export function foundingInterestPolicy(env: NodeJS.ProcessEnv): InterestPolicy | null {
  const key = env.FOUNDING_INTEREST_SECRET ?? '';
  const consentVersion = env.FOUNDING_INTEREST_REVIEWED_CONSENT_VERSION ?? '';
  const rawDays = env.FOUNDING_INTEREST_RETENTION_DAYS ?? '';
  const retentionDays = Number(rawDays);
  // Explicit settings tie the public flag to a reviewed version and retention
  // policy. The absent settings never enable collecting a real email address.
  if (!/^[a-f0-9]{64}$/i.test(key) || !/^[a-zA-Z0-9._-]{1,80}$/.test(consentVersion) || !/^\d{1,3}$/.test(rawDays) || retentionDays < 1 || retentionDays > 365)
    return null;
  const configuredDomains = (env.FOUNDING_INTEREST_DISPOSABLE_DOMAINS ?? '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  return { key: Buffer.from(key, 'hex'), consentVersion, retentionDays, disposableDomains: new Set([...defaultDisposable, ...configuredDomains]) };
}

const mac = (key: Buffer, purpose: string, value: string) => createHmac('sha256', key).update(purpose).update('\0').update(value).digest('hex');
const matches = (a: string, b: string) => /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export class FoundingInterestLimiter {
  private readonly rate: RateLimiter;
  private readonly key = randomBytes(32);
  private lastSweep = 0;
  constructor(private readonly now = Date.now) {
    this.rate = new RateLimiter(now);
  }
  check(operation: 'register' | 'verify' | 'withdraw' | 'support', ip: string | undefined, email?: string) {
    if (this.now() - this.lastSweep >= HOUR) {
      this.rate.sweep(HOUR);
      this.lastSweep = this.now();
    }
    const check = (kind: string, raw: string, limit: number) => {
      const key = mac(this.key, `${operation}:${kind}`, raw);
      if ((!this.rate.has(key) && this.rate.trackedCount() >= 20_000) || !this.rate.allow(key, limit, HOUR)) throw new FoundingError(429, 'rate_limited');
    };
    check('ip', ip ?? 'unknown', operation === 'support' ? 300 : 30);
    if (email) check('email', email, operation === 'register' ? 4 : 10);
  }
}

export type FoundingMail = (message: { to: string; subject: string; text: string }) => Promise<void>;
export async function registerFoundingInterest(
  pool: Pool,
  policy: InterestPolicy,
  mail: FoundingMail,
  body: z.infer<typeof interestRegistration>,
  now = Date.now(),
) {
  if (body.consentVersion !== policy.consentVersion) throw new FoundingError(409, 'consent_version_changed');
  const domain = body.email.split('@')[1].split('.');
  if (domain.some((_, i) => policy.disposableDomains.has(domain.slice(i).join('.')))) throw new FoundingError(400, 'disposable_email');
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  const digest = mac(policy.key, 'm7-code-v1', `${body.email}\0${code}`);
  // A unique key and conditional upsert serialize duplicate registrations.
  // Durable reservation comes before delivery, and concurrent requests don't
  // replace a current code or change an already verified contact.
  const { rowCount } = await pool.query(
    `
    INSERT INTO founding_interests AS fi (id, created_at, email, display_name, recognition, locale, consent_version, verification_code_hash, code_expires_at, retention_until)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (email) DO UPDATE SET id = EXCLUDED.id, created_at = EXCLUDED.created_at, display_name = EXCLUDED.display_name,
      recognition = EXCLUDED.recognition, locale = EXCLUDED.locale, consent_version = EXCLUDED.consent_version,
      verification_code_hash = EXCLUDED.verification_code_hash, code_expires_at = EXCLUDED.code_expires_at,
      retention_until = EXCLUDED.retention_until, failed_attempts = 0, verified_at = NULL
    WHERE (fi.verified_at IS NULL AND (fi.code_expires_at IS NULL OR fi.code_expires_at <= EXCLUDED.created_at))
       OR fi.retention_until <= EXCLUDED.created_at`,
    [
      randomUUID(),
      new Date(now),
      body.email,
      body.displayName ?? null,
      body.recognition,
      body.locale,
      body.consentVersion,
      digest,
      new Date(now + CODE_TTL),
      new Date(now + PENDING_TTL),
    ],
  );
  if (rowCount) {
    try {
      await mail({ to: body.email, ...foundingVerificationCopy(body.locale, code) });
    } catch (error) {
      await pool.query(`DELETE FROM founding_interests WHERE email = $1 AND verification_code_hash = $2 AND verified_at IS NULL`, [body.email, digest]);
      if (error instanceof AuthError && error.status === 429) throw new FoundingError(429, 'rate_limited');
      throw new FoundingError(503, 'email_unavailable');
    }
  }
  return { status: 'verification-requested' as const };
}

export async function verifyFoundingInterest(pool: Pool, policy: InterestPolicy, body: z.infer<typeof interestVerification>, now = Date.now()) {
  const outcome = await foundingTransaction(pool, async (db) => {
    const {
      rows: [row],
    } = await db.query<{ id: string; verification_code_hash: string; failed_attempts: number }>(
      `
      SELECT id, verification_code_hash, failed_attempts FROM founding_interests WHERE email = $1 AND verified_at IS NULL
        AND withdrawn_at IS NULL AND consent_version = $2 AND code_expires_at > $3 AND retention_until > $3 FOR UPDATE`,
      [body.email, policy.consentVersion, new Date(now)],
    );
    if (!row || row.failed_attempts >= MAX_ATTEMPTS) return null;
    if (!matches(mac(policy.key, 'm7-code-v1', `${body.email}\0${body.code}`), row.verification_code_hash)) {
      await db.query('UPDATE founding_interests SET failed_attempts = failed_attempts + 1 WHERE id = $1', [row.id]);
      return null;
    }
    const expiry = now + policy.retentionDays * DAY;
    await db.query(
      `UPDATE founding_interests SET verified_at = $2, verification_code_hash = NULL, code_expires_at = NULL, failed_attempts = 0, retention_until = $3 WHERE id = $1`,
      [row.id, new Date(now), new Date(expiry)],
    );
    await recordFoundingAudit(db, 'holder', 'founding_interest.verify', row.id, 1);
    const tokenBody = `${row.id}.${expiry}`;
    return { status: 'verified' as const, withdrawalToken: `${tokenBody}.${mac(policy.key, 'm7-withdraw-v1', tokenBody)}` };
  });
  if (!outcome) throw new FoundingError(400, 'invalid_or_expired_code');
  return outcome;
}

const anonymize = `email = NULL, display_name = NULL, locale = NULL, recognition = 'anonymous', verification_code_hash = NULL, code_expires_at = NULL, failed_attempts = 0`;
export async function withdrawFoundingInterest(pool: Pool, policy: InterestPolicy, token: string, now = Date.now()) {
  const [id, expires, sig, extra] = token.split('.');
  if (
    extra !== undefined ||
    !uuid.safeParse(id).success ||
    !/^\d{13}$/.test(expires ?? '') ||
    Number(expires) <= now ||
    !matches(mac(policy.key, 'm7-withdraw-v1', `${id}.${expires}`), sig ?? '')
  )
    throw new FoundingError(400, 'invalid_or_expired_token');
  await foundingTransaction(pool, async (db) => {
    const { rowCount } = await db.query(
      `UPDATE founding_interests SET withdrawn_at = $3, ${anonymize} WHERE id = $1 AND verified_at IS NOT NULL AND withdrawn_at IS NULL AND retention_until = $2 RETURNING id`,
      [id, new Date(Number(expires)), new Date(now)],
    );
    if (rowCount) await recordFoundingAudit(db, 'holder', 'founding_interest.withdraw', id, 1);
  });
  return { status: 'withdrawn' as const };
}

export async function foundingSupportStatus(pool: Pool, now = Date.now()) {
  const {
    rows: [row],
  } = await pool.query<{ verifiedCount: number }>(
    `SELECT count(*)::integer AS "verifiedCount" FROM founding_interests WHERE verified_at IS NOT NULL AND withdrawn_at IS NULL AND retention_until > $1`,
    [new Date(now)],
  );
  return { status: 'available' as const, verifiedCount: row.verifiedCount };
}

export async function listFoundingInterests(pool: Pool, actor: string, query: z.infer<typeof interestList>, csv = false, now = Date.now()) {
  const limit = csv ? CSV_LIMIT : (query.limit ?? 50);
  const cursor = query.before?.split('Z.');
  if (cursor && (!z.iso.datetime().safeParse(`${cursor[0]}Z`).success || !uuid.safeParse(cursor[1]).success)) throw new FoundingError(400, 'invalid_input');
  return foundingTransaction(pool, async (db) => {
    const { rows } = await db.query<InterestRow>(
      `
      SELECT id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt", email, display_name AS "displayName",
        recognition, locale, consent_version AS "consentVersion", verified_at AS "verifiedAt", withdrawn_at AS "withdrawnAt"
      FROM founding_interests WHERE retention_until > $1 AND (verified_at IS NOT NULL OR withdrawn_at IS NOT NULL)
       AND ($2::text IS NULL OR ($2 = 'withdrawn' AND withdrawn_at IS NOT NULL) OR ($2 = 'verified' AND verified_at IS NOT NULL AND withdrawn_at IS NULL))
       AND ($3::text IS NULL OR locale = $3) AND ($4::text IS NULL OR recognition = $4)
       AND ($5::timestamptz IS NULL OR (created_at, id) < ($5::timestamptz, $6::uuid))
      ORDER BY created_at DESC, id DESC LIMIT $7`,
      [new Date(now), query.status ?? null, query.locale ?? null, query.recognition ?? null, cursor ? `${cursor[0]}Z` : null, cursor?.[1] ?? null, limit + 1],
    );
    if (csv && rows.length > limit) throw new FoundingError(422, 'export_limit_exceeded');
    const interests = rows.slice(0, limit);
    const last = interests.at(-1);
    await recordFoundingAudit(db, actor, csv ? 'founding_interest.export' : 'founding_interest.list', null, interests.length);
    return { interests, nextBefore: !csv && last && rows.length > limit ? `${last.createdAt}.${last.id}` : null };
  });
}

type InterestRow = {
  id: string;
  createdAt: string;
  email: string | null;
  displayName: string | null;
  recognition: string;
  locale: string | null;
  consentVersion: string;
  verifiedAt: Date | null;
  withdrawnAt: Date | null;
};
const csvText = (cell: unknown) => {
  const value = cell instanceof Date ? cell.toISOString() : String(cell ?? '');
  // Quote column separators and neutralize spreadsheet formulas even after leading whitespace.
  return `"${(/^[\s\p{C}]*[=+\-@]/u.test(value) || /^[\t\r\n]/.test(value) ? "'" + value : value).replaceAll('"', '""')}"`;
};
export function foundingInterestsCsv(rows: InterestRow[]) {
  const fields = ['id', 'createdAt', 'email', 'displayName', 'recognition', 'locale', 'consentVersion', 'verifiedAt', 'withdrawnAt'] as const;
  return [fields.join(','), ...rows.map((r) => fields.map((f) => csvText(r[f])).join(',')), ''].join('\r\n');
}

export async function eraseFoundingInterest(pool: Pool, actor: string, id: string, mode: 'delete' | 'anonymize', now = Date.now()) {
  await foundingTransaction(pool, async (db) => {
    const result =
      mode === 'delete'
        ? await db.query('DELETE FROM founding_interests WHERE id = $1', [id])
        : await db.query(`UPDATE founding_interests SET withdrawn_at = COALESCE(withdrawn_at, $2), ${anonymize} WHERE id = $1`, [id, new Date(now)]);
    if (!result.rowCount) throw new FoundingError(404, 'interest_not_found');
    await recordFoundingAudit(db, actor, `founding_interest.${mode}`, id, 1);
  });
}

export async function pruneFoundingInterests(pool: Pool, now = Date.now()) {
  return foundingTransaction(pool, async (db) => {
    const { rowCount } = await db.query(
      `DELETE FROM founding_interests WHERE id IN (SELECT id FROM founding_interests WHERE retention_until <= $1 ORDER BY retention_until LIMIT 1000 FOR UPDATE SKIP LOCKED)`,
      [new Date(now)],
    );
    if (rowCount) await recordFoundingAudit(db, 'system', 'founding_interest.retention', null, rowCount);
    return rowCount ?? 0;
  });
}
