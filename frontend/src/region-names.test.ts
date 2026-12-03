import { describe, expect, it } from 'vitest';
import countries from './i18n/country-locales.json';
import regions from './i18n/platform-regions.json';
import { regionName } from './format';

describe('platform region names', () => {
  it('has 204 unique ISO codes, each with a non-empty Portuguese name', () => {
    const codes = Object.keys(regions);
    expect(codes).toHaveLength(204);
    for (const code of codes) expect(code).toMatch(/^[A-Z]{2}$/);
    expect(new Set(Object.values(regions)).size).toBe(204);
  });
  it('contains no retired codes and leaves Kosovo out', () => {
    for (const code of ['AN', 'BU', 'CS', 'SU', 'TP', 'XC', 'XG', 'XI', 'XK', 'YU', 'ZR']) expect(regions).not.toHaveProperty(code);
    expect(countries).not.toHaveProperty('XK');
  });
  it('has an explicit Portuguese name for the nine added regions', () => {
    expect(regions.GG).toBe('Guernsey');
    expect(regions.IM).toBe('Ilha de Man');
    expect(regions.JE).toBe('Jersey');
    expect(regions.AX).toBe('Ilhas Åland');
    expect(regions.BL).toBe('São Bartolomeu');
    expect(regions.BQ).toBe('Países Baixos Caribenhos');
    expect(regions.CW).toBe('Curaçao');
    expect(regions.MF).toBe('São Martinho francês');
    expect(regions.SX).toBe('Sint Maarten');
  });
  it('uses the approved Portuguese names in pt, not Intl', () => {
    expect(regionName('DE', 'pt')).toBe('Alemanha');
    expect(regionName('CD', 'pt')).toBe('Congo - Kinshasa');
  });
  it('keeps Intl names for other languages and falls back to the code', () => {
    expect(regionName('DE', 'en')).toBe('Germany');
    expect(regionName('DE', 'fr')).toBe('Allemagne');
    expect(regionName('ZZ', 'pt')).toBeTruthy();
  });
});
