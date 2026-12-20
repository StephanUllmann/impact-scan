import { describe, expect, it } from 'vitest';
import {
  extractHealthMarks,
  parseHealthMark,
  validateGtin,
} from '../src/index.js';

describe('validateGtin (A19 & Phase 0 Rule 1)', () => {
  it('accepts valid Phase 0 sample EAN-13 codes', () => {
    for (const gtin of [
      '3017620422003', // Nutella
      '4335619081925', // Milbona
      '4008452027589', // Weihenstephan H-Milch
      '4008452044241', // Weihenstephan Quark
      '4008452027596', // Weihenstephan Edeka GTIN
    ]) {
      const res = validateGtin(gtin);
      expect(res).toEqual({ ok: true, gtin, format: 'GTIN-13' });
    }
  });

  it('preserves leading zeros for GTIN-8, GTIN-12, GTIN-13, GTIN-14', () => {
    const gtin8 = validateGtin('00123457');
    expect(gtin8).toEqual({ ok: true, gtin: '00123457', format: 'GTIN-8' });

    const gtin13LeadingZero = validateGtin('0012345678905');
    expect(gtin13LeadingZero).toEqual({
      ok: true,
      gtin: '0012345678905',
      format: 'GTIN-13',
    });

    const gtin14 = validateGtin('04008452027589');
    expect(gtin14).toEqual({ ok: true, gtin: '04008452027589', format: 'GTIN-14' });
  });

  it('rejects invalid check digit without silently correcting it (A19)', () => {
    const res = validateGtin('3017620422004'); // last digit should be 3
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('invalid_check_digit');
    }
  });

  it('rejects non-digit input and wrong lengths', () => {
    const badChars = validateGtin('400845202758X');
    expect(badChars.ok).toBe(false);
    if (!badChars.ok) expect(badChars.code).toBe('invalid_characters');

    const badLen = validateGtin('40084520275');
    expect(badLen.ok).toBe(false);
    if (!badLen.ok) expect(badLen.code).toBe('invalid_length');
  });
});

describe('parseHealthMark & extractHealthMarks (Phase 0 samples)', () => {
  it('parses German oval health marks and preserves leading zeros and raw text', () => {
    const sn = parseHealthMark('DE SN-008 EG');
    expect(sn.ok).toBe(true);
    if (sn.ok) {
      expect(sn.mark.normalized).toBe('DE SN-008 EG');
      expect(sn.mark.countryCode).toBe('DE');
      expect(sn.mark.regionCode).toBe('SN');
      expect(sn.mark.establishmentCode).toBe('SN-008');
      expect(sn.mark.suffix).toBe('EG');
    }

    const spaced = parseHealthMark('de  by 00103 eg');
    expect(spaced.ok).toBe(true);
    if (spaced.ok) {
      expect(spaced.mark.raw).toBe('de  by 00103 eg');
      expect(spaced.mark.normalized).toBe('DE BY-00103 EG');
      expect(spaced.mark.establishmentCode).toBe('BY-00103');
    }
  });

  it('normalizes a hyphen-separated suffix separately from the establishment ID', () => {
    expect(parseHealthMark('DE-BY-901-EG')).toMatchObject({
      ok: true, mark: { normalized: 'DE BY-901 EG', establishmentCode: 'BY-901', suffix: 'EG' },
    });
  });

  it('extracts DE BY-103 EG and ignores FSC-C014047 (Weihenstephan Phase 0 sample)', () => {
    const result = extractHealthMarks('DE BY-103 EG, FSC-C014047');
    expect(result.valid).toHaveLength(1);
    expect(result.valid[0]?.normalized).toBe('DE BY-103 EG');
    expect(result.ignored).toEqual(['FSC-C014047']);
  });

  it('preserves foreign country codes for non-German EU marks', () => {
    const fr = parseHealthMark('FR 53.054.001 CE');
    expect(fr.ok).toBe(true);
    if (fr.ok) {
      expect(fr.mark.countryCode).toBe('FR');
      expect(fr.mark.normalized).toBe('FR 53.054.001 CE');
      expect(fr.mark.formatKind).toBe('eu_other');
    }
  });

  it('parses old German legacy category marks (EZ, EV, EFP, EZG, EWG) and new EU suffix marks', () => {
    const legacy3 = parseHealthMark('DE\nEFP 12\nEG');
    expect(legacy3.ok).toBe(true);
    if (legacy3.ok) {
      expect(legacy3.mark.normalized).toBe('DE EFP-12 EG');
      expect(legacy3.mark.establishmentCode).toBe('EFP-12');
      expect(legacy3.mark.formatKind).toBe('de_legacy_category');
      expect(legacy3.mark.regionCode).toBeNull();
    }

    const legacyEwg = parseHealthMark('DE EZ 0916 EWG');
    expect(legacyEwg.ok).toBe(true);
    if (legacyEwg.ok) {
      expect(legacyEwg.mark.normalized).toBe('DE EZ-0916 EWG');
      expect(legacyEwg.mark.establishmentCode).toBe('EZ-0916');
      expect(legacyEwg.mark.suffix).toBe('EWG');
      expect(legacyEwg.mark.formatKind).toBe('de_legacy_category');
    }

    const newEu = parseHealthMark('DE\nBY 103\nEU');
    expect(newEu.ok).toBe(true);
    if (newEu.ok) {
      expect(newEu.mark.normalized).toBe('DE BY-103 EU');
      expect(newEu.mark.establishmentCode).toBe('BY-103');
      expect(newEu.mark.suffix).toBe('EU');
      expect(newEu.mark.formatKind).toBe('de_state');
      expect(newEu.mark.matchKey).toBe('DE:BY-103');
    }

    const oldEg = parseHealthMark('DE BY-103 EG');
    expect(oldEg.ok).toBe(true);
    if (oldEg.ok && newEu.ok) {
      expect(oldEg.mark.matchKey).toBe(newEu.mark.matchKey);
    }
  });
});
