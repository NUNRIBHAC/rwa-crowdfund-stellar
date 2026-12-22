import type { Request } from 'express';
import type { Pool } from 'pg';
import { AuthError, authenticate } from './accounts.js';
import type { CommunityStore } from './community-store.js';

export type FoundingRole = 'admin' | 'operator' | 'compliance_reviewer';
export type FoundingCredential = { id: string; role: FoundingRole };
export class FoundingError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
  }
}

export async function authorizeFounding(
  req: Request,
  pool: Pool,
  community: () => Promise<CommunityStore>,
  allowed: readonly FoundingRole[],
): Promise<FoundingCredential> {
  // Require a real, individually revocable application session. Neither the
  // legacy shared key nor any caller-supplied role or identity is trusted.
  const authorization = req.header('authorization');
  if (!authorization) throw new FoundingError(401, 'unauthorized');
  let key: string;
  try {
    key = (await authenticate(await community(), authorization)).publicKey;
  } catch (error) {
    if (error instanceof AuthError) throw new FoundingError(401, 'unauthorized');
    throw error;
  }
  const {
    rows: [actor],
  } = await pool.query<FoundingCredential>('SELECT id, role FROM founding_user_refs WHERE account_key = $1', [key]);
  if (!actor || !allowed.includes(actor.role)) throw new FoundingError(403, 'forbidden');
  return actor;
}
