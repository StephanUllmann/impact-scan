import type { Actor } from './schemas.js';

export type HealthMarkFormatKind = 'de_state' | 'de_legacy_category' | 'eu_other';

export interface ParsedHealthMark {
  raw: string;
  normalized: string;
  matchKey: string;
  formatKind: HealthMarkFormatKind;
  countryCode: string;
  regionCode: string | null;
  establishmentCode: string;
  suffix: string | null;
}

export type HealthMarkParseResult =
  | { ok: true; mark: ParsedHealthMark }
  | { ok: false; raw: string; reason: string };

const GERMAN_STATE_CODES = new Set([
  'BW',
  'BY',
  'BE',
  'BB',
  'HB',
  'HH',
  'HE',
  'MV',
  'NI',
  'NW',
  'RP',
  'SL',
  'SN',
  'ST',
  'SH',
  'TH',
]);

// Legacy pre-2006 German category prefixes (Fleisch, Geflügel, Milch, Fisch, Ei, etc.)
const GERMAN_LEGACY_CATEGORIES = new Set([
  'EV',
  'EZ',
  'EM',
  'EP',
  'EF',
  'ES',
  'EFP',
  'EZG',
  'EUZ',
  'EU',
  'EWG',
]);

// Known EU / EEA / CH / UK country codes for animal-origin oval health marks
const EU_OVAL_COUNTRY_CODES = new Set([
  'AT',
  'BE',
  'BG',
  'CH',
  'CY',
  'CZ',
  'DE',
  'DK',
  'EE',
  'EL',
  'ES',
  'FI',
  'FR',
  'GR',
  'HR',
  'HU',
  'IE',
  'IS',
  'IT',
  'LI',
  'LT',
  'LU',
  'LV',
  'MT',
  'NL',
  'NO',
  'PL',
  'PT',
  'RO',
  'SE',
  'SI',
  'SK',
  'UK',
]);

// Recognized EU/national suffixes inside oval health marks (including EU under Reg. (EU) 2024/1141 and legacy EWG)
const VALID_SUFFIXES = new Set([
  'EG',
  'EC',
  'EU',
  'CE',
  'EK',
  'EF',
  'EO',
  'EY',
  'ES',
  'EZ',
  'EB',
  'WE',
  'EWG',
  'EV',
  'EM',
]);

// Known non-health-mark prefixes (e.g. forestry seals, French EMB packaging codes, lot/expiry)
const IGNORED_PREFIXES = /^(?:FSC|PEFC|EMB|PACK|LOT|MHD|EAN|GTIN|ISO|CHARG|L\d)\b/i;

/**
 * Parses a single EU/German oval health mark (Identitäts-/Genusstauglichkeitskennzeichen).
 * Preserves leading zeros in the establishment code and keeps both raw & normalized strings.
 */
export function parseHealthMark(rawInput: string): HealthMarkParseResult {
  const raw = rawInput.trim();
  if (!raw) {
    return { ok: false, raw, reason: 'Leeres Kennzeichen.' };
  }

  if (IGNORED_PREFIXES.test(raw)) {
    return {
      ok: false,
      raw,
      reason: 'Kein EU-Identitätskennzeichen (z. B. FSC- oder EMB-Code).',
    };
  }

  // Collapse whitespace and normalize separators for parsing while preserving raw
  const cleaned = raw
    .toUpperCase()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Pattern 1: German oval marks
  // Supports both current Bundesland marks (DE BY-103 EG / EU) and legacy category marks (DE EFP-12 EG / DE EZ-0916 EWG).
  // Prefer a separate suffix in DE-BY-103-EG over consuming -EG as part of the number.
  const deMatch = cleaned.match(
    /^DE[\s-]+([A-Z]{2,3})[\s-]+([A-Z0-9]{1,8}(?:-[A-Z0-9]{1,4})??)(?:[\s-]+([A-Z]{2,3}))?$/
  );

  if (deMatch) {
    const secondToken = deMatch[1]!;
    const numberPart = deMatch[2]!;
    const suffixPart = deMatch[3] ?? null;

    const isState = GERMAN_STATE_CODES.has(secondToken);
    const isLegacyDeCategory = !isState && GERMAN_LEGACY_CATEGORIES.has(secondToken);

    if (!isState && !isLegacyDeCategory) {
      return {
        ok: false,
        raw,
        reason: `Unbekanntes deutsches Kürzel „${secondToken}“.`,
      };
    }

    if (!/\d/.test(numberPart)) {
      return {
        ok: false,
        raw,
        reason: 'Die Betriebsnummer muss mindestens eine Ziffer enthalten.',
      };
    }

    if (suffixPart && !VALID_SUFFIXES.has(suffixPart)) {
      return {
        ok: false,
        raw,
        reason: `Unbekanntes Endkürzel „${suffixPart}“.`,
      };
    }

    const establishmentCode = `${secondToken}-${numberPart}`;
    const normalized = suffixPart
      ? `DE ${establishmentCode} ${suffixPart}`
      : `DE ${establishmentCode}`;

    return {
      ok: true,
      mark: {
        raw,
        normalized,
        matchKey: `DE:${establishmentCode}`,
        formatKind: isState ? 'de_state' : 'de_legacy_category',
        countryCode: 'DE',
        regionCode: isState ? secondToken : null,
        establishmentCode,
        suffix: suffixPart,
      },
    };
  }

  // Pattern 2: German numeric without Bundesland (rare legacy e.g. DE 12345 EG) or other EU country marks
  // Examples: AT 40123 EG, FR 53.054.001 CE, NL 1234 EG, IT 03 123 CE, PL 12345678 WE
  const euMatch = cleaned.match(
    /^([A-Z]{2})[\s-]+([A-Z0-9][A-Z0-9.\s/-]{0,16}?)(?:[\s-]+(EG|EC|EU|CE|EK|EF|EO|EY|ES|EZ|EB|WE|EWG))?$/
  );

  if (euMatch) {
    const countryCode = euMatch[1]!;
    const body = euMatch[2]!.trim().replace(/\s+/g, ' ');
    const suffixPart = euMatch[3] ?? null;

    if (!EU_OVAL_COUNTRY_CODES.has(countryCode)) {
      return {
        ok: false,
        raw,
        reason: `Unbekannter Ländercode „${countryCode}“.`,
      };
    }

    if (!/\d/.test(body)) {
      return {
        ok: false,
        raw,
        reason: 'Keine gültige Zulassungsnummer erkannt.',
      };
    }

    const normalizedBody = body.replace(/\s+/g, '-');
    const normalized = suffixPart
      ? `${countryCode} ${normalizedBody} ${suffixPart}`
      : `${countryCode} ${normalizedBody}`;

    return {
      ok: true,
      mark: {
        raw,
        normalized,
        matchKey: `${countryCode}:${normalizedBody}`,
        formatKind: countryCode === 'DE' ? 'de_legacy_category' : 'eu_other',
        countryCode,
        regionCode: null,
        establishmentCode: normalizedBody,
        suffix: suffixPart,
      },
    };
  }

  return {
    ok: false,
    raw,
    reason: 'Format nicht als EU-Identitätskennzeichen erkannt (z. B. DE BY-103 EG).',
  };
}

/**
 * Extracts valid EU oval health marks from a comma/semicolon/newline-separated string
 * such as Open Food Facts `emb_codes`. Ignores non-health-marks like `FSC-C014047`.
 */
export function extractHealthMarks(text: string | null | undefined): {
  valid: ParsedHealthMark[];
  ignored: string[];
} {
  if (!text || !text.trim()) {
    return { valid: [], ignored: [] };
  }

  const tokens = text
    .split(/[,;\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const valid: ParsedHealthMark[] = [];
  const ignored: string[] = [];
  const seenNormalized = new Set<string>();

  for (const token of tokens) {
    const parsed = parseHealthMark(token);
    if (parsed.ok) {
      if (!seenNormalized.has(parsed.mark.normalized)) {
        seenNormalized.add(parsed.mark.normalized);
        valid.push(parsed.mark);
      }
    } else {
      ignored.push(token);
    }
  }

  return { valid, ignored };
}

/**
 * Matches a parsed health mark against actors using canonical matchKey (country + exact establishment code).
 * - Matches EG / EU / EWG suffix transitions for the exact same approval number (e.g. DE BY-103 EU === DE BY-103 EG).
 * - Strictly preserves leading zeros (DE SN-016 !== DE SN-16) and country codes.
 * - Keeps legacy numbers separate from current numbers unless an actor explicitly documents `health_mark_legacy`.
 */
export function findActorsForHealthMark(actors: Actor[], mark: ParsedHealthMark | string): Actor[] {
  const parsed = typeof mark === 'string' ? parseHealthMark(mark) : { ok: true as const, mark };
  if (!parsed.ok) return [];
  const targetKey = parsed.mark.matchKey;

  const matched: Actor[] = [];
  for (const actor of actors) {
    const rawValues = [actor.externalIds.health_mark, actor.externalIds.health_mark_legacy].filter(
      (v): v is string => Boolean(v && v.trim())
    );

    let isMatch = false;
    for (const rawVal of rawValues) {
      const tokens = rawVal
        .split(/[,;]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      for (const token of tokens) {
        const actorMark = parseHealthMark(token);
        if (actorMark.ok && actorMark.mark.matchKey === targetKey) {
          isMatch = true;
          break;
        }
      }
      if (isMatch) break;
    }

    if (isMatch) {
      matched.push(actor);
    }
  }

  return matched;
}
