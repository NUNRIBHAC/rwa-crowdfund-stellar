import type { Pool } from 'pg';
import { z } from 'zod';
import { foundingTransaction, recordFoundingAudit } from './founding-db.js';
import { FoundingError } from './founding-access.js';
import { MAIL_LOCALES } from './email-templates.js';

const campaignPage = z
  .string()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(100));
export const campaignListParams = z.strictObject({ limit: campaignPage.optional(), after: z.uuid().optional() });
export const campaignPublishBody = z.strictObject({ offerVersionId: z.uuid() });
const translation = z.object({ title: z.string().trim().min(1).max(250), summary: z.string().trim().min(1).max(5000) });
const approvedTranslations = z.record(z.enum(MAIL_LOCALES), translation);
type VersionState = {
  id: string;
  version: number;
  status: 'draft' | 'approved' | 'published';
  approvedBy: string | null;
  publishedAt: Date | null;
  translations: unknown;
};

export async function listFoundingCampaigns(pool: Pool, query: z.infer<typeof campaignListParams>) {
  const limit = query.limit ?? 30;
  const { rows } = await pool.query<{ id: string; label: string; versions: unknown[] }>(
    `
    SELECT c.id, c.label, COALESCE(v.versions, '[]'::jsonb) AS versions FROM founding_offer_campaigns c
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(summary) ORDER BY summary.version DESC) AS versions FROM (
        SELECT id, version, status, published_at AS "publishedAt" FROM offer_versions WHERE campaign_id = c.id ORDER BY version DESC LIMIT 100
      ) summary
    ) v ON true
    WHERE c.synthetic AND ($1::uuid IS NULL OR c.id > $1) ORDER BY c.id LIMIT $2`,
    [query.after ?? null, limit + 1],
  );
  const campaigns = rows.slice(0, limit);
  return { campaigns, nextAfter: rows.length > limit ? campaigns.at(-1)!.id : null };
}

export async function readFoundingCampaign(pool: Pool, id: string) {
  return foundingTransaction(pool, async (db) => {
    await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {
      rows: [campaign],
    } = await db.query<{ id: string; label: string }>('SELECT id, label FROM founding_offer_campaigns WHERE id = $1 AND synthetic', [id]);
    if (!campaign) throw new FoundingError(404, 'campaign_not_found');
    const { rows: versions } = await db.query(
      `
      SELECT v.id, v.version, v.status, v.instrument_class AS "instrumentClass", v.min_ticket_eur AS "minTicketEur", v.max_ticket_eur AS "maxTicketEur",
        v.terms, v.translations, v.authored_by AS "authoredBy", v.approved_by AS "approvedBy", v.approved_at AS "approvedAt",
        v.published_at AS "publishedAt", COALESCE(d.documents, '[]'::jsonb) AS kiis
      FROM offer_versions v
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(to_jsonb(doc) ORDER BY doc.locale, doc.version DESC) AS documents FROM (
          SELECT k.id, k.version, k.locale, k.title, k.sha256, k.status, k.authored_by AS "authoredBy", k.approved_by AS "approvedBy",
            k.approved_at AS "approvedAt", (s.kiis_document_id IS NOT NULL) AS "publishedSnapshot"
          FROM kiis_documents k LEFT JOIN offer_published_kiis s ON s.kiis_document_id = k.id
          WHERE k.offer_version_id = v.id ORDER BY (s.kiis_document_id IS NOT NULL) DESC, k.locale, k.version DESC LIMIT 100
        ) doc
      ) d ON true WHERE v.campaign_id = $1 ORDER BY v.version DESC LIMIT 100`,
      [id],
    );
    return { ...campaign, versions };
  });
}

export async function publishFoundingCampaign(pool: Pool, actor: string, campaignId: string, offerVersionId: string) {
  return foundingTransaction(pool, async (db) => {
    const campaign = await db.query('SELECT id FROM founding_offer_campaigns WHERE id = $1 AND synthetic FOR UPDATE', [campaignId]);
    if (!campaign.rowCount) throw new FoundingError(404, 'campaign_not_found');
    const {
      rows: [offer],
    } = await db.query<VersionState>(
      `
      SELECT id, version, status, approved_by AS "approvedBy", published_at AS "publishedAt", translations
      FROM offer_versions WHERE campaign_id = $1 AND id = $2 FOR UPDATE`,
      [campaignId, offerVersionId],
    );
    if (!offer) throw new FoundingError(404, 'offer_version_not_found');
    if (offer.publishedAt) return { id: offer.id, status: 'published' as const, publishedAt: offer.publishedAt };
    if (!offer.approvedBy) throw new FoundingError(409, 'offer_approval_required');
    if (!approvedTranslations.safeParse(offer.translations).success) throw new FoundingError(409, 'offer_translations_required');
    if (
      (
        await db.query('SELECT id FROM offer_versions WHERE campaign_id = $1 AND version > $2 AND published_at IS NOT NULL LIMIT 1', [
          campaignId,
          offer.version,
        ])
      ).rowCount
    )
      throw new FoundingError(409, 'newer_offer_published');
    // The latest document in each configured locale must be approved. Never
    // silently fall back to an older approved file where a newer draft exists.
    const { rows: docs } = await db.query<{ id: string; locale: string; approved: boolean }>(
      `
      SELECT DISTINCT ON (locale) id, locale, approved_at IS NOT NULL AS approved FROM kiis_documents
      WHERE offer_version_id = $1 ORDER BY locale, version DESC`,
      [offer.id],
    );
    if (!MAIL_LOCALES.every((lang) => docs.some((d) => d.locale === lang && d.approved))) throw new FoundingError(409, 'kiis_approval_required');
    await db.query(
      `INSERT INTO offer_published_kiis(offer_version_id, locale, kiis_document_id)
      SELECT $1, d.locale, d.id FROM unnest($2::text[], $3::uuid[]) AS d(locale, id)`,
      [offer.id, docs.map((d) => d.locale), docs.map((d) => d.id)],
    );
    const {
      rows: [{ publishedAt }],
    } = await db.query<{ publishedAt: Date }>(
      `
      UPDATE offer_versions SET published_at = statement_timestamp(), published_by = $2 WHERE id = $1 RETURNING published_at AS "publishedAt"`,
      [offer.id, actor],
    );
    await recordFoundingAudit(db, actor, 'founding_offer.publish', offer.id, 1);
    return { id: offer.id, status: 'published' as const, publishedAt };
  });
}

export async function approveFoundingKiis(pool: Pool, actor: string, id: string) {
  return foundingTransaction(pool, async (db) => {
    // Serialize approval and publish for an exact offer version. Approving
    // a newer version requires a separate draft offer, not a silent swap.
    const {
      rows: [offer],
    } = await db.query<{ id: string; published: boolean }>(
      `
      SELECT v.id, v.published_at IS NOT NULL AS published FROM offer_versions v
      JOIN founding_offer_campaigns c ON c.id = v.campaign_id AND c.synthetic
      JOIN kiis_documents k ON k.offer_version_id = v.id WHERE k.id = $1 FOR UPDATE OF v`,
      [id],
    );
    if (!offer) throw new FoundingError(404, 'kiis_not_found');
    const {
      rows: [doc],
    } = await db.query<{ authoredBy: string; approvedBy: string | null; approvedAt: Date | null }>(
      `
      SELECT authored_by AS "authoredBy", approved_by AS "approvedBy", approved_at AS "approvedAt" FROM kiis_documents
      WHERE id = $1 AND offer_version_id = $2 FOR UPDATE`,
      [id, offer.id],
    );
    if (!doc) throw new FoundingError(404, 'kiis_not_found');
    if (doc.authoredBy === actor) throw new FoundingError(403, 'kiis_self_approval_forbidden');
    if (doc.approvedAt) {
      if (doc.approvedBy !== actor) throw new FoundingError(409, 'kiis_already_approved');
      return { id, status: 'approved' as const, approvedAt: doc.approvedAt };
    }
    if (offer.published) throw new FoundingError(409, 'offer_already_published');
    const {
      rows: [{ approvedAt }],
    } = await db.query<{ approvedAt: Date }>(
      `
      UPDATE kiis_documents SET approved_by = $2, approved_at = statement_timestamp() WHERE id = $1 RETURNING approved_at AS "approvedAt"`,
      [id, actor],
    );
    await recordFoundingAudit(db, actor, 'founding_kiis.approve', id, 1);
    return { id, status: 'approved' as const, approvedAt };
  });
}
