import { useSyncExternalStore } from 'react';
import { routeHash, type Route } from './router';

/** Explicit URL choices keep their existing meaning. No stored user setting. */
export function fixturePreference(search: string): boolean | null {
  const value = new URLSearchParams(search).get('fixtures');
  return value === '1' ? true : value === '0' ? false : null;
}

/** The presentation catalog is the default, not the user's account or real offers. */
export function sampleModeFor(route: Route, preference: boolean | null): boolean {
  if (preference !== null) return preference;
  return route.name === 'home' || route.name === 'investments' || (route.name === 'campaign' && !!route.campaignId?.startsWith('fixture-'));
}

/** Links must disambiguate testnet records and samples with the same ID. */
export function marketRouteHref(route: Route, fixtures: boolean): string {
  return `${routeHash(route)}?fixtures=${fixtures ? '1' : '0'}`;
}

function subscribe(callback: () => void) {
  window.addEventListener('popstate', callback);
  window.addEventListener('fixturemodechange', callback);
  return () => {
    window.removeEventListener('popstate', callback);
    window.removeEventListener('fixturemodechange', callback);
  };
}

export function useFixturePreference(): boolean | null {
  // The router also re-renders App on internal link navigation. Read the
  // current query on that render, including when only the query changed.
  return useSyncExternalStore(
    subscribe,
    () => fixturePreference(window.location.search),
    () => null,
  );
}

export function setFixturePreference(fixtures: boolean) {
  const url = new URL(window.location.href);
  url.searchParams.set('fixtures', fixtures ? '1' : '0');
  if (url.href === window.location.href) return;
  window.history.replaceState(window.history.state, '', url);
  window.dispatchEvent(new Event('fixturemodechange'));
}
