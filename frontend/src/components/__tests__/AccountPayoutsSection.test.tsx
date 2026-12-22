// Account payout history: only completed money-back events are listed, with
// formatted amounts and a testnet tx link, and the empty state is honest
// (no fabricated payouts, no "returns").
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import AccountPayoutsSection from '../AccountPayoutsSection';

const ACTOR = 'GDJF4GJDFTO3XA562HC4NRMLRAGJ6HQOJFG7US3LBIN5K44GEF2FNKCT';

function ok(v: unknown) {
  return new Response(JSON.stringify(v), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function renderSection() {
  return render(
    <I18nProvider>
      <AccountPayoutsSection actor={ACTOR} />
    </I18nProvider>,
  );
}

describe('AccountPayoutsSection', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('lists completed payouts with formatted amount and testnet tx link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        ok({
          payouts: [
            {
              hash: 'a1b2',
              campaign: 'qa-backfill2',
              action: 'refund',
              amount: '1',
              status: 'SUCCESS',
              createdAt: '2026-10-30T10:00:00Z',
              updatedAt: '2026-10-30T10:05:00Z',
            },
          ],
        }),
      ),
    );
    renderSection();
    const item = await screen.findByText('qa-backfill2');
    expect(item).toBeTruthy();
    const li = item.closest('li')!;
    expect(li.textContent).toContain('1 USDC');
    const link = li.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('https://stellar.expert/explorer/testnet/tx/a1b2');
  });

  it.each([
    ['withdraw', '1.2500000', '1.25 USDC'],
    ['refund', '0.0000001', '0.0000001 USDC'],
    ['withdraw', '9007199254740993.0000001', '9,007,199,254,740,993.0000001 USDC'],
    ['withdraw', null, null],
    ['refund', 'invalid', null],
  ])('shows %s USDC amount %s without scaling twice or crashing', async (action, amount, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(ok({ payouts: [{ hash: 'test-hash', campaign: 'test-payout', action, amount, status: 'SUCCESS', createdAt: null }] })),
    );
    renderSection();
    const item = (await screen.findByText('test-payout')).closest('li')!;
    if (expected === null) expect(item.textContent).not.toContain('USDC');
    else expect(item.textContent).toContain(expected);
  });

  it('honest empty state when no completed payouts exist', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ok({ payouts: [] })));
    renderSection();
    expect(await screen.findByText('No payouts recorded yet. Completed refunds or withdrawals will appear here.')).toBeTruthy();
  });

  it('load failure shows an unavailable message, NOT a false empty state', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    renderSection();
    expect(await screen.findByText('Payout history could not be loaded. That does not mean there are no payouts - try again later.')).toBeTruthy();
    expect(screen.queryByText('No payouts recorded yet. Completed refunds or withdrawals will appear here.')).toBeNull();
  });
});

it('shows loading without an error or empty claim while the read is pending', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  );
  renderSection();
  expect(screen.getByRole('status').textContent).toContain('Loading');
  expect(screen.queryByText(/could not be loaded/)).toBeNull();
});
