import { describe, expect, it } from 'vitest';
import {
  evaluateOcrResult,
  evaluateProduct,
  findActorsForHealthMark,
  parseHealthMark,
  type Actor,
  type OcrModelExtraction,
  type SnapshotData,
} from '../src/index.js';

const TEST_ACTORS: Actor[] = [
  {
    id: 'fac-016',
    kind: 'facility',
    name: 'Käserei Almblick 016 GmbH',
    legalForm: 'GmbH',
    seat: 'Bayern',
    companySize: 'medium',
    externalIds: { health_mark: 'DE BY-016 EG' },
    aliases: ['Almblick'],
  },
  {
    id: 'fac-018',
    kind: 'facility',
    name: 'Käserei Talhof 018 GmbH',
    legalForm: 'GmbH',
    seat: 'Bayern',
    companySize: 'medium',
    externalIds: { health_mark: 'DE BY-018 EG' },
    aliases: ['Talhof'],
  },
  {
    id: 'fac-legacy',
    kind: 'facility',
    name: 'Traditionsmetzgerei Muster GmbH',
    legalForm: 'GmbH',
    seat: 'Niedersachsen',
    companySize: 'medium',
    externalIds: {
      health_mark: 'DE NI-10123 EG',
      health_mark_legacy: 'DE EFP-12 EG',
    },
    aliases: [],
  },
  {
    id: 'fac-sn-016',
    kind: 'facility',
    name: 'Molkerei Sachsen 016 GmbH',
    legalForm: 'GmbH',
    seat: 'Sachsen',
    companySize: 'large',
    externalIds: { health_mark: 'DE SN-016 EG' },
    aliases: [],
  },
];

describe('findActorsForHealthMark (old/new formats & leading zeros)', () => {
  it('matches new EU suffix (2024/1141) to the same approval number with EG suffix', () => {
    const parsed = parseHealthMark('DE BY-016 EU');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(findActorsForHealthMark(TEST_ACTORS, parsed.mark).map((a) => a.id)).toEqual(['fac-016']);
  });

  it('never conflates leading zeros (DE SN-16 EG must not match DE SN-016 EG)', () => {
    const parsed = parseHealthMark('DE SN-16 EG');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(findActorsForHealthMark(TEST_ACTORS, parsed.mark)).toEqual([]);
  });

  it('matches explicitly documented legacy German marks without conflating unrelated state marks', () => {
    const legacy = parseHealthMark('DE EFP 12 EG');
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) return;
    expect(findActorsForHealthMark(TEST_ACTORS, legacy.mark).map((a) => a.id)).toEqual([
      'fac-legacy',
    ]);

    const wrongState = parseHealthMark('DE NI-12 EG');
    expect(wrongState.ok).toBe(true);
    if (!wrongState.ok) return;
    expect(findActorsForHealthMark(TEST_ACTORS, wrongState.mark)).toEqual([]);
  });
});

describe('evaluateOcrResult (reflections, confusions A08, multiple ovals, non-marks)', () => {
  it('returns clear_proposal for high-confidence unambiguous reading without image issues', () => {
    const extraction: OcrModelExtraction = {
      marks: [
        {
          rawText: 'DE\nBY 016\nEU',
          confidence: 'high',
          alternativeReadings: [],
          ambiguousChars: [],
          issues: [],
        },
      ],
      brandText: 'Almblick',
      productName: 'Bergkäse',
      manufacturerText: null,
      imageIssues: [],
    };

    const analysis = evaluateOcrResult(extraction, TEST_ACTORS);
    expect(analysis.outcome).toBe('clear_proposal');
    expect(analysis.isUncertain).toBe(false);
    expect(analysis.primaryReading?.normalizedMark).toBe('DE BY-016 EU');
    expect(analysis.primaryReading?.matchedActors.map((a) => a.id)).toEqual(['fac-016']);
    expect(analysis.candidates).toHaveLength(1);
  });

  it('A08: keeps 016 vs 018 digit confusion uncertain even when both match DB actors', () => {
    const extraction: OcrModelExtraction = {
      marks: [
        {
          rawText: 'DE BY-016 EG',
          confidence: 'medium',
          alternativeReadings: ['DE BY-018 EG'],
          ambiguousChars: [
            {
              readChar: '6',
              alternatives: ['8'],
              reason: 'Lichtreflexion auf der letzten Ziffer',
            },
          ],
          issues: ['reflection', 'uncertain_digit'],
        },
      ],
      brandText: 'Hofkäse',
      productName: 'Schnittkäse',
      manufacturerText: null,
      imageIssues: ['reflection'],
    };

    const analysis = evaluateOcrResult(extraction, TEST_ACTORS);
    expect(analysis.outcome).toBe('ambiguous_proposal');
    expect(analysis.isUncertain).toBe(true);
    expect(analysis.issues).toContain('reflection');
    expect(analysis.issues).toContain('uncertain_digit');
    expect(analysis.candidates.map((c) => c.normalizedMark)).toEqual([
      'DE BY-016 EG',
      'DE BY-018 EG',
    ]);
    expect(analysis.candidates[0]?.matchedActors.map((a) => a.id)).toEqual(['fac-016']);
    expect(analysis.candidates[1]?.matchedActors.map((a) => a.id)).toEqual(['fac-018']);
  });

  it('marks low/medium confidence or reflection as uncertain even if only one candidate matches DB', () => {
    const extraction: OcrModelExtraction = {
      marks: [
        {
          rawText: 'DE BY-016 EG',
          confidence: 'medium',
          alternativeReadings: ['DE BY-019 EG'], // 019 is NOT in DB, 016 IS in DB
          ambiguousChars: [{ readChar: '6', alternatives: ['9'] }],
          issues: ['reflection'],
        },
      ],
      brandText: null,
      productName: null,
      manufacturerText: null,
      imageIssues: [],
    };

    const analysis = evaluateOcrResult(extraction, TEST_ACTORS);
    // "Ein gültiger Treffer für eine andere Ziffer beweist die OCR-Lesung nicht."
    expect(analysis.outcome).toBe('ambiguous_proposal');
    expect(analysis.isUncertain).toBe(true);
    expect(analysis.candidates.map((c) => c.normalizedMark)).toEqual([
      'DE BY-016 EG',
      'DE BY-019 EG',
    ]);
  });

  it('flags multiple distinct ovals on a single pack as ambiguous (never auto-selects one)', () => {
    const extraction: OcrModelExtraction = {
      marks: [
        {
          rawText: 'DE BY-016 EG',
          confidence: 'high',
          alternativeReadings: [],
          ambiguousChars: [],
          issues: [],
        },
        {
          rawText: 'DE SN-016 EG',
          confidence: 'high',
          alternativeReadings: [],
          ambiguousChars: [],
          issues: [],
        },
      ],
      brandText: null,
      productName: null,
      manufacturerText: null,
      imageIssues: [],
    };

    const analysis = evaluateOcrResult(extraction, TEST_ACTORS);
    expect(analysis.outcome).toBe('ambiguous_proposal');
    expect(analysis.isUncertain).toBe(true);
    expect(analysis.issues).toContain('multiple_ovals');
    expect(analysis.candidates).toHaveLength(2);
  });

  it('filters out FSC/EMB/LOT codes returned by OCR and reports no_mark_found', () => {
    const extraction: OcrModelExtraction = {
      marks: [
        {
          rawText: 'FSC-C014047',
          confidence: 'high',
          alternativeReadings: [],
          ambiguousChars: [],
          issues: [],
        },
        {
          rawText: 'LOT 202612',
          confidence: 'high',
          alternativeReadings: [],
          ambiguousChars: [],
          issues: [],
        },
      ],
      brandText: 'Weihenstephan',
      productName: null,
      manufacturerText: null,
      imageIssues: [],
    };

    const analysis = evaluateOcrResult(extraction, TEST_ACTORS);
    expect(analysis.outcome).toBe('no_mark_found');
    expect(analysis.isUncertain).toBe(true);
    expect(analysis.candidates).toHaveLength(0);
    expect(analysis.ignoredRawMarks).toEqual(['FSC-C014047', 'LOT 202612']);
  });

  it('reports unmatched_mark for a clear valid mark not yet present in the register', () => {
    const extraction: OcrModelExtraction = {
      marks: [
        {
          rawText: 'DE NW-55555 EG',
          confidence: 'high',
          alternativeReadings: [],
          ambiguousChars: [],
          issues: [],
        },
      ],
      brandText: null,
      productName: null,
      manufacturerText: 'Abgefüllt in Musterstadt',
      imageIssues: [],
    };

    const analysis = evaluateOcrResult(extraction, TEST_ACTORS);
    expect(analysis.outcome).toBe('unmatched_mark');
    expect(analysis.isUncertain).toBe(false);
    expect(analysis.primaryReading?.normalizedMark).toBe('DE NW-55555 EG');
    expect(analysis.primaryReading?.matchedActors).toEqual([]);
  });

  it('resolves new EU-suffix currentPack against EG-registered actor in evaluateProduct without falsely flagging EG/EU transition as two plants', () => {
    const data: SnapshotData = {
      products: [
        {
          id: 'prod-cheese',
          gtin: '2000000000084',
          name: 'Bergkäse',
          brandText: 'Almblick',
          source: 'test',
          sourceUpdatedAt: null,
        },
      ],
      observations: [
        {
          id: 'obs-1',
          productId: 'prod-cheese',
          gtin: '2000000000084',
          observedAt: '2026-11-01T00:00:00Z',
          rawMark: 'DE BY-016 EG',
          normalizedMark: 'DE BY-016 EG',
          countryCode: 'DE',
          establishmentCode: 'BY-016',
          readMethod: 'manual_mark',
          confirmationStatus: 'confirmed',
          resolvedActorId: 'fac-016',
          ambiguousCandidateActorIds: [],
          notes: null,
        },
        {
          id: 'obs-2',
          productId: 'prod-cheese',
          gtin: '2000000000084',
          observedAt: '2026-12-01T00:00:00Z',
          rawMark: 'DE BY-016 EU',
          normalizedMark: 'DE BY-016 EU',
          countryCode: 'DE',
          establishmentCode: 'BY-016',
          readMethod: 'ocr',
          confirmationStatus: 'confirmed',
          resolvedActorId: 'fac-016',
          ambiguousCandidateActorIds: [],
          notes: null,
        },
      ],
      actors: TEST_ACTORS,
      productActorLinks: [],
      actorRelationships: [],
      events: [],
      evidence: [],
      statementEvidence: [],
      checkRecords: [],
    };

    const withEuPack = evaluateProduct({
      gtin: '2000000000084',
      data,
      evaluationDate: '2026-12-20T10:00:00Z',
      currentPack: { rawMark: 'DE BY-016 EU', normalizedMark: 'DE BY-016 EU' },
    });
    expect(withEuPack.involvedActors.map((a) => a.actorId)).toEqual(['fac-016']);

    const barcodeOnly = evaluateProduct({
      gtin: '2000000000084',
      data,
      evaluationDate: '2026-12-20T10:00:00Z',
    });
    expect(barcodeOnly.gaps.some((g) => g.includes('verschiedene Kennzeichen'))).toBe(false);
  });
});
