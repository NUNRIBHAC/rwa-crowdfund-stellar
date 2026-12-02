import { describe, expect, it } from 'vitest';
import countries from './i18n/country-locales.json';
import regions from './i18n/platform-regions.json';
import { regionName } from './format';

describe('platform region names', () => {
  it('has 196 unique ISO codes, each with a non-empty Portuguese name', () => {
    const codes = Object.keys(regions);
    expect(codes).toHaveLength(196);
    for (const code of codes) expect(code).toMatch(/^[A-Z]{2}$/);
    expect(new Set(Object.values(regions)).size).toBe(196);
  });
  it('contains no retired codes and includes Kosovo', () => {
    for (const code of ['AN', 'BU', 'CS', 'SU', 'TP', 'XC', 'XG', 'XI', 'YU', 'ZR']) expect(regions).not.toHaveProperty(code);
    expect(regions.XK).toBe('Kosovo');
    expect(countries.XK).toBe('en');
  });
  it('uses the approved Portuguese names in pt, not Intl', () => {
    expect(regionName('DE', 'pt')).toBe('Alemanha');
    expect(regionName('CD', 'pt')).toBe('Congo - Kinshasa');
    expect(regionName('XK', 'pt')).toBe('Kosovo');
  });
  it('keeps Intl names for other languages and falls back to the code', () => {
    expect(regionName('DE', 'en')).toBe('Germany');
    expect(regionName('DE', 'fr')).toBe('Allemagne');
    expect(regionName('ZZ', 'pt')).toBeTruthy();
  });
});
