// Investor holdings view: the session wallet's per-campaign position from the
// same cap table the operator sees, for campaigns with a SUCCESS contribute or
// refund in the journal. INTENDED/on-chain basis and UNKNOWN are surfaced,
// never coerced to 0. No holder right, dividend or obligation is implied.
// The read is session-scoped: the server derives the wallet from the signed-in
// session, so the section is only mounted for a proven wallet session.
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { formatAmount, tpl } from '../format';
import { marketRouteHref } from '../sample-mode';
import { fetchAccountHoldings } from '../community/api';

type Holding = {
  campaignId: string;
  position: string; // decimal units string, or 'UNKNOWN'
  positionSource: 'on-chain' | 'journal-intended' | 'unknown';
  basisPoints: number | null;
  note?: string;
  registerComplete: boolean;
  basisMixed: boolean;
};

type Data = { holdings: Holding[]; unavailable: string[] };

// Convert decimal API values without floating-point rounding or loss of precision.
function decimalUnits(value: string): string {
  if (!/^\d+(\.\d{1,7})?$/.test(value)) throw new Error('Invalid holdings amount');
  const [whole, fraction = ''] = value.split('.');
  return (BigInt(whole) * 10000000n + BigInt(fraction.padEnd(7, '0'))).toString();
}

export default function AccountHoldingsSection({ token }: { token: string }) {
  const { locale, m } = useI18n();
  const a = m.account;
  const [state, setState] = useState<'loading' | 'error' | Data>('loading');

  useEffect(() => {
    let live = true;
    setState('loading');
    fetchAccountHoldings(token)
      .then((j) => {
        if (!live) return;
        setState({
          holdings: Array.isArray(j.holdings)
            ? j.holdings.map((h: Holding) => {
                if (h.position !== 'UNKNOWN') decimalUnits(h.position);
                return h;
              })
            : [],
          unavailable: Array.isArray(j.unavailable) ? j.unavailable : [],
        });
      })
      .catch(() => {
        if (live) setState('error');
      });
    return () => {
      live = false;
    };
  }, [token]);

  const sourceLabel = (s: Holding['positionSource']) =>
    s === 'on-chain' ? a.holdingsSourceOnchain : s === 'journal-intended' ? a.holdingsSourceJournal : a.holdingsSourceUnknown;

  return (
    <section aria-label={a.holdingsAria}>
      <h2 className="section-title">{a.holdingsTitle}</h2>
      <p className="account-note">{a.holdingsNote}</p>
      {state === 'loading' ? (
        <p className="community-loading" role="status">
          {m.community.loading}
        </p>
      ) : state === 'error' ? (
        <p className="community-error" role="status">
          {a.holdingsUnavailable}
        </p>
      ) : state.holdings.length === 0 && state.unavailable.length === 0 ? (
        <p className="empty-state">{a.holdingsEmpty}</p>
      ) : (
        <>
          <ul className="activity-list">
            {state.holdings.map((h) => (
              <li key={h.campaignId}>
                <a href={marketRouteHref({ name: 'campaign', campaignId: h.campaignId }, false)}>{h.campaignId}</a> -{' '}
                <strong>{h.position === 'UNKNOWN' ? a.holdingsUnknown : formatAmount(decimalUnits(h.position), locale)}</strong> (
                {sourceLabel(h.positionSource)})
                {h.basisPoints !== null && ` - ${(h.basisPoints / 100).toLocaleString(locale, { maximumFractionDigits: 2 })}% ${a.holdingsShareLabel}`}
                {!h.registerComplete && ` - ${a.holdingsRegisterIncomplete}`}
                {h.basisMixed && ` ${a.holdingsBasisMixed}`}
              </li>
            ))}
          </ul>
          {state.unavailable.length > 0 && <p className="community-note">{tpl(a.holdingsUnavailableCampaigns, { list: state.unavailable.join(', ') })}</p>}
        </>
      )}
    </section>
  );
}
