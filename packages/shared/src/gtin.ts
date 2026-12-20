export type GtinErrorCode =
  | 'empty'
  | 'invalid_characters'
  | 'invalid_length'
  | 'invalid_check_digit';

export type GtinValidationResult =
  | { ok: true; gtin: string; format: 'GTIN-8' | 'GTIN-12' | 'GTIN-13' | 'GTIN-14' }
  | { ok: false; code: GtinErrorCode; message: string };

const ALLOWED_LENGTHS = new Set([8, 12, 13, 14]);

/**
 * Computes the standard GS1 Mod-10 check digit for the payload digits
 * (all digits except the final check digit).
 */
export function computeGs1CheckDigit(payloadDigits: string): number {
  let sum = 0;
  // Weight 3 starts from the rightmost payload digit and alternates 3, 1, 3, 1...
  for (let i = 0; i < payloadDigits.length; i++) {
    const digit = payloadDigits.charCodeAt(payloadDigits.length - 1 - i) - 48;
    const weight = i % 2 === 0 ? 3 : 1;
    sum += digit * weight;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Strictly validates a GTIN string without silently padding or fixing missing check digits.
 * Preserves leading zeros. Allows trimming outer whitespace and spaces/hyphens only if stripped?
 * Per Phase 0 rules: no silent completion; only trim surrounding whitespace.
 */
export function validateGtin(rawInput: string): GtinValidationResult {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'empty',
      message: 'Bitte eine Barcode-Nummer (GTIN/EAN) eingeben.',
    };
  }

  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      code: 'invalid_characters',
      message: 'Eine GTIN darf nur Ziffern enthalten.',
    };
  }

  if (!ALLOWED_LENGTHS.has(trimmed.length)) {
    return {
      ok: false,
      code: 'invalid_length',
      message: `Ungültige Länge (${trimmed.length} Ziffern). Erlaubt sind 8, 12, 13 oder 14 Ziffern.`,
    };
  }

  const payload = trimmed.slice(0, -1);
  const actualCheckDigit = Number(trimmed.slice(-1));
  const expectedCheckDigit = computeGs1CheckDigit(payload);

  if (actualCheckDigit !== expectedCheckDigit) {
    return {
      ok: false,
      code: 'invalid_check_digit',
      message: 'Die Prüfziffer stimmt nicht. Bitte Barcode-Nummer prüfen.',
    };
  }

  const format = `GTIN-${trimmed.length}` as 'GTIN-8' | 'GTIN-12' | 'GTIN-13' | 'GTIN-14';
  return { ok: true, gtin: trimmed, format };
}
