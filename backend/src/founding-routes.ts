import express from 'express';
import type { Pool } from 'pg';
import { z, ZodError } from 'zod';
import { authorizeFounding, FoundingError, type FoundingRole } from './founding-access.js';
import { browserSessionTransport } from './browser-session.js';
import { clientIp } from './client-ip.js';
import type { CommunityStore } from './community-store.js';
import {
  eraseFoundingInterest,
  FoundingInterestLimiter,
  foundingInterestPolicy,
  foundingInterestsCsv,
  foundingSupportStatus,
  foundingUuid,
  interestErase,
  interestFilters,
  interestList,
  interestRegistration,
  interestVerification,
  interestWithdrawal,
  listFoundingInterests,
  registerFoundingInterest,
  verifyFoundingInterest,
  withdrawFoundingInterest,
  type FoundingMail,
} from './founding-interests.js';
import {
  approveFoundingKiis,
  campaignListParams,
  campaignPublishBody,
  listFoundingCampaigns,
  publishFoundingCampaign,
  readFoundingCampaign,
} from './founding-offers.js';

export const FOUNDING_PUBLIC = '/api/founding-campaign';
export const FOUNDING_ADMIN = '/api/admin';
const admin = ['admin'] as const;
const interestsRead = ['admin', 'operator'] as const;
const offerRead = ['admin', 'compliance_reviewer'] as const;
const reviewer = ['compliance_reviewer'] as const;

export type FoundingRouteDeps = {
  env?: NodeJS.ProcessEnv;
  pool: () => Pool | null;
  community: () => Promise<CommunityStore>;
  mail: () => FoundingMail | null;
  canMail: (address: string) => boolean;
  clientIp?: typeof clientIp;
  clock?: () => number;
};

export function createFoundingRouter(deps: FoundingRouteDeps) {
  const env = deps.env ?? process.env;
  const clock = deps.clock ?? Date.now;
  const ip = deps.clientIp ?? clientIp;
  const limiter = new FoundingInterestLimiter(clock);
  const router = express.Router({ caseSensitive: true, strict: true });
  const browser = browserSessionTransport();
  const localOrSynthetic = () => ['test', 'development', 'staging', 'demo'].includes(env.DEPLOYMENT_ENV ?? '');
  const interestFlag = () => localOrSynthetic() && env.interest_list_enabled === '1';
  const offerFlag = () => localOrSynthetic() && env.versioned_offer_enabled === '1';
  const requirePool = () => {
    const pool = deps.pool();
    if (!pool) throw new FoundingError(503, 'feature_unavailable');
    return pool;
  };
  const policy = () => {
    const current = foundingInterestPolicy(env);
    if (!current) throw new FoundingError(503, 'feature_unavailable');
    return current;
  };
  const assertInterestFlag = () => {
    if (!interestFlag()) throw new FoundingError(503, 'feature_unavailable');
  };
  const parseBody = (req: express.Request) => {
    if (!req.is('application/json')) throw new FoundingError(415, 'json_required');
    return req.body;
  };
  type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
  const guarded =
    (run: Handler): express.RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store').set('X-Content-Type-Options', 'nosniff');
      try {
        await run(req, res);
      } catch (error) {
        if (error instanceof ZodError) res.status(400).json({ code: 'invalid_input' });
        else if (error instanceof FoundingError) {
          if (error.status === 429) res.set('Retry-After', '3600');
          res.status(error.status).json({ code: error.code });
        } else {
          // Never log an upstream message, bearer, SQL parameter, recipient or code.
          console.error(JSON.stringify({ event: 'founding.api_unavailable' }));
          res.status(503).json({ code: 'feature_unavailable' });
        }
      }
    };
  const secured = (
    flag: () => boolean,
    allowed: readonly FoundingRole[],
    run: (pool: Pool, actor: string, req: express.Request, res: express.Response) => Promise<unknown>,
  ) => [
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      res.set('Cache-Control', 'no-store');
      if (!flag()) {
        res.status(503).json({ code: 'feature_unavailable' });
        return;
      }
      return browser(req, res, next);
    },
    guarded(async (req, res) => {
      const pool = requirePool();
      const actor = await authorizeFounding(req, pool, deps.community, allowed);
      return run(pool, actor.id, req, res);
    }),
  ];

  router.get(
    `${FOUNDING_PUBLIC}/support-status`,
    guarded(async (req, res) => {
      if (!interestFlag() || !foundingInterestPolicy(env)) return res.json({ status: 'unavailable' });
      limiter.check('support', ip(req));
      try {
        return res.json(await foundingSupportStatus(requirePool(), clock()));
      } catch {
        return res.status(503).json({ status: 'unavailable' });
      }
    }),
  );
  router.post(
    `${FOUNDING_PUBLIC}/interest`,
    guarded(async (req, res) => {
      assertInterestFlag();
      const body = interestRegistration.parse(parseBody(req));
      limiter.check('register', ip(req), body.email);
      const current = policy();
      const mail = deps.mail();
      if (!mail) throw new FoundingError(503, 'email_unavailable');
      // Until the signed M12 launch gate is implemented, only pre-authorized
      // synthetic recipient addresses may be used on non-local deployments.
      if (!deps.canMail(body.email)) return res.status(202).json({ status: 'verification-requested' });
      return res.status(202).json(await registerFoundingInterest(requirePool(), current, mail, body, clock()));
    }),
  );
  router.post(
    `${FOUNDING_PUBLIC}/interest/verify`,
    guarded(async (req, res) => {
      assertInterestFlag();
      const body = interestVerification.parse(parseBody(req));
      limiter.check('verify', ip(req), body.email);
      return res.json(await verifyFoundingInterest(requirePool(), policy(), body, clock()));
    }),
  );
  router.post(
    `${FOUNDING_PUBLIC}/interest/withdraw`,
    guarded(async (req, res) => {
      assertInterestFlag();
      const body = interestWithdrawal.parse(parseBody(req));
      limiter.check('withdraw', ip(req));
      return res.json(await withdrawFoundingInterest(requirePool(), policy(), body.token, clock()));
    }),
  );
  router.get(
    `${FOUNDING_ADMIN}/founding-interests`,
    ...secured(interestFlag, interestsRead, async (pool, actor, req, res) => {
      return res.json(await listFoundingInterests(pool, actor, interestList.parse(req.query), false, clock()));
    }),
  );
  router.get(
    `${FOUNDING_ADMIN}/founding-interests.csv`,
    ...secured(interestFlag, admin, async (pool, actor, req, res) => {
      const data = await listFoundingInterests(pool, actor, interestFilters.parse(req.query), true, clock());
      return res.attachment('founding-interests.csv').type('text/csv; charset=utf-8').send(foundingInterestsCsv(data.interests));
    }),
  );
  router.delete(
    `${FOUNDING_ADMIN}/founding-interests/:id`,
    ...secured(interestFlag, admin, async (pool, actor, req, res) => {
      const id = foundingUuid.parse(req.params.id);
      const { mode } = interestErase.parse(interestEraseQuery(req.query));
      await eraseFoundingInterest(pool, actor, id, mode, clock());
      return res.status(204).end();
    }),
  );
  router.get(
    `${FOUNDING_ADMIN}/campaigns`,
    ...secured(offerFlag, offerRead, async (pool, _actor, req, res) => {
      return res.json(await listFoundingCampaigns(pool, campaignListParams.parse(req.query)));
    }),
  );
  router.get(
    `${FOUNDING_ADMIN}/campaigns/:id`,
    ...secured(offerFlag, offerRead, async (pool, _actor, req, res) => {
      return res.json(await readFoundingCampaign(pool, foundingUuid.parse(req.params.id)));
    }),
  );
  router.post(
    `${FOUNDING_ADMIN}/campaigns/:id/publish`,
    ...secured(offerFlag, admin, async (pool, actor, req, res) => {
      const { offerVersionId } = campaignPublishBody.parse(parseBody(req));
      return res.json(await publishFoundingCampaign(pool, actor, foundingUuid.parse(req.params.id), offerVersionId));
    }),
  );
  router.post(
    `${FOUNDING_ADMIN}/kiis/:id/approve`,
    ...secured(offerFlag, reviewer, async (pool, actor, req, res) => {
      if (Object.keys(req.query).length || (req.body !== undefined && !z.strictObject({}).safeParse(req.body).success))
        throw new FoundingError(400, 'invalid_input');
      return res.json(await approveFoundingKiis(pool, actor, foundingUuid.parse(req.params.id)));
    }),
  );
  return router;
}

function interestEraseQuery(query: express.Request['query']) {
  return Object.hasOwn(query, 'mode') ? query : { ...query, mode: 'anonymize' };
}
