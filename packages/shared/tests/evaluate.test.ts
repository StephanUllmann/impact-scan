import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RULE_PROFILE,
  evaluateProduct,
  type EvidenceRecord,
  type PersonalDecision,
  type SnapshotData,
} from '../src/index.js';

const EVAL_DATE = '2026-12-20T10:00:00Z';

function emptyData(): SnapshotData {
  return {
    products: [],
    observations: [],
    actors: [],
    productActorLinks: [],
    actorRelationships: [],
    events: [],
    evidence: [],
    statementEvidence: [],
    checkRecords: [],
  };
}

function makeEvidence(id: string, overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id,
    sourceName: 'Testregister',
    datasetId: 'ds-1',
    url: 'https://example.org/evidence/' + id,
    documentVersion: 'v1',
    citationLocator: 'Eintrag 1',
    publishedAt: '2026-01-15T00:00:00Z',
    retrievedAt: '2026-12-01T00:00:00Z',
    usageRestriction: null,
    retractedAt: null,
    ...overrides,
  };
}

describe('evaluateProduct – Phase 0 acceptance scenarios A06–A18', () => {
  it('A06: small business with insufficient data uses explicit small-company message, unknown size uses neutral message', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-honey',
      gtin: '2000000000060',
      name: 'Regionaler Blütenhonig',
      brandText: 'Imkerei Musterbach',
      source: 'test',
      sourceUpdatedAt: '2026-12-01T00:00:00Z',
    });
    data.actors.push({
      id: 'actor-imkerei',
      kind: 'facility',
      name: 'Imkerei Musterbach',
      legalForm: null,
      seat: 'Musterbach',
      companySize: 'small',
      externalIds: {},
      aliases: [],
    });
    data.evidence.push(makeEvidence('ev-label'));
    data.productActorLinks.push({
      id: 'pal-1',
      productId: 'prod-honey',
      observationId: null,
      actorId: 'actor-imkerei',
      role: 'manufactured_by',
      validFrom: '2025-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-12-01T00:00:00Z',
      recheckBy: '2027-06-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.statementEvidence.push({
      statementType: 'product_actor_link',
      statementId: 'pal-1',
      evidenceId: 'ev-label',
      stance: 'supports',
    });

    const smallRes = evaluateProduct({
      gtin: '2000000000060',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(smallRes.effectiveStatus).toBe('unknown');
    expect(smallRes.primaryReason).toBe(
      'Zu diesem kleinen Betrieb gibt es zu wenige verlässliche Angaben.'
    );

    // Same actor with unknown companySize must NOT assume small company
    data.actors[0]!.companySize = 'unknown';
    const unknownSizeRes = evaluateProduct({
      gtin: '2000000000060',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(unknownSizeRes.effectiveStatus).toBe('unknown');
    expect(unknownSizeRes.primaryReason).not.toContain('kleinen Betrieb');
  });

  it('A07: same GTIN observed with two different ovals does not silently assign a facility on barcode-only scan', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-milk',
      gtin: '4335619081925',
      name: 'Haltbare Vollmilch',
      brandText: 'Milbona',
      source: 'off',
      sourceUpdatedAt: '2026-12-01T00:00:00Z',
    });
    data.actors.push(
      {
        id: 'fac-1',
        kind: 'facility',
        name: 'Molkerei Nord',
        legalForm: 'GmbH',
        seat: 'Sachsen',
        companySize: 'large',
        externalIds: { health_mark: 'DE SN-008 EG' },
        aliases: [],
      },
      {
        id: 'fac-2',
        kind: 'facility',
        name: 'Molkerei Süd',
        legalForm: 'GmbH',
        seat: 'Bayern',
        companySize: 'large',
        externalIds: { health_mark: 'DE BY-103 EG' },
        aliases: [],
      }
    );
    data.observations.push(
      {
        id: 'obs-1',
        productId: 'prod-milk',
        gtin: '4335619081925',
        observedAt: '2026-10-01T00:00:00Z',
        rawMark: 'DE SN-008 EG',
        normalizedMark: 'DE SN-008 EG',
        countryCode: 'DE',
        establishmentCode: 'SN-008',
        readMethod: 'manual_mark',
        confirmationStatus: 'confirmed',
        resolvedActorId: 'fac-1',
        ambiguousCandidateActorIds: [],
        notes: null,
      },
      {
        id: 'obs-2',
        productId: 'prod-milk',
        gtin: '4335619081925',
        observedAt: '2026-11-15T00:00:00Z',
        rawMark: 'DE BY-103 EG',
        normalizedMark: 'DE BY-103 EG',
        countryCode: 'DE',
        establishmentCode: 'BY-103',
        readMethod: 'manual_mark',
        confirmationStatus: 'confirmed',
        resolvedActorId: 'fac-2',
        ambiguousCandidateActorIds: [],
        notes: null,
      }
    );

    const barcodeOnly = evaluateProduct({
      gtin: '4335619081925',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(barcodeOnly.effectiveStatus).toBe('unknown');
    expect(barcodeOnly.needsOvalHint).toBe(true);
    expect(barcodeOnly.involvedActors).toHaveLength(0);
    expect(barcodeOnly.gaps.some((g) => g.includes('verschiedene Kennzeichen'))).toBe(true);

    // When user specifies current pack's oval, only that facility is used for this pack
    const withCurrentMark = evaluateProduct({
      gtin: '4335619081925',
      data,
      evaluationDate: EVAL_DATE,
      currentPack: { rawMark: 'DE BY-103 EG', normalizedMark: 'DE BY-103 EG' },
    });
    expect(withCurrentMark.involvedActors.map((a) => a.actorId)).toEqual(['fac-2']);
  });

  it('A08: ambiguous mark candidates (016 vs 018) never auto-assign', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-cheese',
      gtin: '2000000000084',
      name: 'Schnittkäse',
      brandText: 'Hofkäse',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push(
      {
        id: 'fac-016',
        kind: 'facility',
        name: 'Käserei 016 GmbH',
        legalForm: 'GmbH',
        seat: 'Bayern',
        companySize: 'medium',
        externalIds: { health_mark: 'DE BY-016 EG' },
        aliases: [],
      },
      {
        id: 'fac-018',
        kind: 'facility',
        name: 'Käserei 018 GmbH',
        legalForm: 'GmbH',
        seat: 'Bayern',
        companySize: 'medium',
        externalIds: { health_mark: 'DE BY-018 EG' },
        aliases: [],
      }
    );

    const res = evaluateProduct({
      gtin: '2000000000084',
      data,
      evaluationDate: EVAL_DATE,
      currentPack: {
        rawMark: 'DE BY-01? EG',
        normalizedMark: null,
        ambiguousCandidateActorIds: ['fac-016', 'fac-018'],
      },
    });
    expect(res.effectiveStatus).toBe('unknown');
    expect(res.needsOvalHint).toBe(true);
    expect(res.involvedActors).toHaveLength(0);
    expect(res.primaryReason).toContain('mehrdeutig');
  });

  it('A09: same-name GmbH and AG are never merged via search names', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a09',
      gtin: '2000000000091',
      name: 'Brotaufstrich',
      brandText: 'Alpenkost',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push(
      {
        id: 'actor-gmbh',
        kind: 'legal_entity',
        name: 'Alpenkost GmbH',
        legalForm: 'GmbH',
        seat: 'München',
        companySize: 'medium',
        externalIds: { register: 'HRB 1001 München' },
        aliases: ['Alpenkost'],
      },
      {
        id: 'actor-ag',
        kind: 'legal_entity',
        name: 'Alpenkost AG',
        legalForm: 'AG',
        seat: 'Hamburg',
        companySize: 'large',
        externalIds: { register: 'HRB 9999 Hamburg' },
        aliases: ['Alpenkost'],
      }
    );
    data.evidence.push(makeEvidence('ev-viol-ag'));
    data.events.push({
      id: 'evt-ag-1',
      actorId: 'actor-ag',
      category: 'environment',
      eventType: 'fine',
      title: 'Umweltverstoß AG',
      summary: 'Rechtskräftiger Umweltverstoß bei Alpenkost AG',
      location: 'Hamburg',
      occurredOn: '2026-03-10T00:00:00Z',
      periodStart: null,
      periodEnd: null,
      proceduralStatus: 'final_ruling',
      remediationNote: null,
      donation: null,
      retractedAt: null,
    });
    data.statementEvidence.push({
      statementType: 'event',
      statementId: 'evt-ag-1',
      evidenceId: 'ev-viol-ag',
      stance: 'supports',
    });

    // No confirmed link to either actor -> must stay grey (unknown), never blame GmbH/AG by alias
    const res = evaluateProduct({
      gtin: '2000000000091',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(res.effectiveStatus).toBe('unknown');
    expect(res.hits).toHaveLength(0);
  });

  it('A10: confirmed brand owner with final environmental violation shows concern even when facility is missing', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a10',
      gtin: '2000000000107',
      name: 'Beispiel-Müsli',
      brandText: 'Nordkorn',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push({
      id: 'actor-nordkorn',
      kind: 'legal_entity',
      name: 'Nordkorn Lebensmittel GmbH',
      legalForm: 'GmbH',
      seat: 'Bremen',
      companySize: 'large',
      externalIds: {},
      aliases: [],
    });
    data.evidence.push(makeEvidence('ev-brand'), makeEvidence('ev-ruling'));
    data.productActorLinks.push({
      id: 'pal-a10',
      productId: 'prod-a10',
      observationId: null,
      actorId: 'actor-nordkorn',
      role: 'brand_owned_by',
      validFrom: '2020-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-11-01T00:00:00Z',
      recheckBy: '2027-05-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.events.push({
      id: 'evt-a10',
      actorId: 'actor-nordkorn',
      category: 'environment',
      eventType: 'administrative_fine',
      title: 'Abwasserverstoß Werk Bremen',
      summary: 'Bestandskräftiges Bußgeld wegen Abwasserverstoßes.',
      location: 'Bremen',
      occurredOn: '2025-12-15T00:00:00Z',
      periodStart: null,
      periodEnd: null,
      proceduralStatus: 'final_ruling',
      remediationNote: 'Filteranlage im Juni 2026 nachgerüstet.',
      donation: null,
      retractedAt: null,
    });
    data.statementEvidence.push(
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a10',
        evidenceId: 'ev-brand',
        stance: 'supports',
      },
      {
        statementType: 'event',
        statementId: 'evt-a10',
        evidenceId: 'ev-ruling',
        stance: 'supports',
      }
    );

    const res = evaluateProduct({
      gtin: '2000000000107',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(res.effectiveStatus).toBe('concern');
    expect(res.primaryReason).toContain('Markeninhaber');
    expect(res.hits[0]?.remediationNote).toContain('Filteranlage');
    expect(res.gaps.some((g) => g.includes('Abfüllbetrieb'))).toBe(true);
  });

  it('A11: personal exclusion of controlling group overrides concern warning with avoid (red)', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a11',
      gtin: '2000000000114',
      name: 'Konzern-Schokoriegel',
      brandText: 'Süßmarke',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push(
      {
        id: 'actor-sub',
        kind: 'legal_entity',
        name: 'Süßmarke Deutschland GmbH',
        legalForm: 'GmbH',
        seat: 'Frankfurt',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      },
      {
        id: 'actor-parent',
        kind: 'group',
        name: 'GlobalFood Holding AG',
        legalForm: 'AG',
        seat: 'Zürich',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      }
    );
    data.evidence.push(makeEvidence('ev-1'), makeEvidence('ev-2'), makeEvidence('ev-3'));
    data.productActorLinks.push({
      id: 'pal-a11',
      productId: 'prod-a11',
      observationId: null,
      actorId: 'actor-sub',
      role: 'brand_owned_by',
      validFrom: '2020-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-11-01T00:00:00Z',
      recheckBy: '2027-05-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.actorRelationships.push({
      id: 'rel-a11',
      sourceActorId: 'actor-sub',
      role: 'controlled_by',
      targetActorId: 'actor-parent',
      validFrom: '2018-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-11-01T00:00:00Z',
      recheckBy: '2027-05-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.events.push({
      id: 'evt-a11-warn',
      actorId: 'actor-sub',
      category: 'labor',
      eventType: 'labor_ruling',
      title: 'Arbeitsrechtsverstoß',
      summary: 'Bestätigter Verstoß gegen Arbeitszeitgesetz.',
      location: 'Frankfurt',
      occurredOn: '2026-04-01T00:00:00Z',
      periodStart: null,
      periodEnd: null,
      proceduralStatus: 'final_ruling',
      remediationNote: null,
      donation: null,
      retractedAt: null,
    });
    data.statementEvidence.push(
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a11',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-a11',
        evidenceId: 'ev-2',
        stance: 'supports',
      },
      {
        statementType: 'event',
        statementId: 'evt-a11-warn',
        evidenceId: 'ev-3',
        stance: 'supports',
      }
    );

    const personalDecisions: PersonalDecision[] = [
      {
        id: 'dec-excl-parent',
        targetType: 'actor',
        targetId: 'actor-parent',
        decisionKind: 'exclusion_actor',
        overrideStatus: null,
        donationRule: null,
        note: 'Konzern meiden',
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ];

    const res = evaluateProduct({
      gtin: '2000000000114',
      data,
      personalDecisions,
      evaluationDate: EVAL_DATE,
    });
    expect(res.effectiveStatus).toBe('avoid');
    expect(res.hits.some((h) => h.severity === 'avoid' && h.path.length === 1)).toBe(true);
    expect(res.hits.some((h) => h.severity === 'concern')).toBe(true);
  });

  it('A12: clear (green) requires complete check for all active criteria, switches to unknown when unchecked criterion added, and never green with zero criteria', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a12',
      gtin: '2000000000121',
      name: 'Geprüfter Apfelsaft',
      brandText: 'Obstgut Klar',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push({
      id: 'actor-klar',
      kind: 'legal_entity',
      name: 'Obstgut Klar GmbH',
      legalForm: 'GmbH',
      seat: 'Bodensee',
      companySize: 'medium',
      externalIds: {},
      aliases: [],
    });
    data.evidence.push(makeEvidence('ev-pal'), makeEvidence('ev-chk'));
    data.productActorLinks.push(
      {
        id: 'pal-a12-brand',
        productId: 'prod-a12',
        observationId: null,
        actorId: 'actor-klar',
        role: 'brand_owned_by',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-03-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
      {
        id: 'pal-a12-fac',
        productId: 'prod-a12',
        observationId: null,
        actorId: 'actor-klar',
        role: 'manufactured_by',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-03-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      }
    );
    data.checkRecords.push({
      id: 'chk-env',
      actorId: 'actor-klar',
      criterion: 'environment',
      periodStart: '2023-12-01T00:00:00Z',
      periodEnd: '2026-12-01T00:00:00Z',
      sourceVersion: '2026-12',
      coverageScope: 'Umweltregister DE',
      gaps: [],
      outcome: 'no_findings',
      checkedAt: '2026-12-01T00:00:00Z',
      recheckBy: '2027-03-01T00:00:00Z',
    });
    data.statementEvidence.push(
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a12-brand',
        evidenceId: 'ev-pal',
        stance: 'supports',
      },
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a12-fac',
        evidenceId: 'ev-pal',
        stance: 'supports',
      },
      {
        statementType: 'check_record',
        statementId: 'chk-env',
        evidenceId: 'ev-chk',
        stance: 'supports',
      }
    );

    // Narrow active criterion ['environment'] -> green!
    const greenRes = evaluateProduct({
      gtin: '2000000000121',
      data,
      ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: ['environment'] },
      evaluationDate: EVAL_DATE,
    });
    expect(greenRes.effectiveStatus).toBe('clear');
    expect(greenRes.checkedScope).toEqual(['environment']);

    // A confirmed oval on an earlier pack does not prove this pack's facility (A07)
    const earlierPack = structuredClone(data);
    earlierPack.productActorLinks.pop();
    const barcodeOnly = () =>
      evaluateProduct({
        gtin: '2000000000121',
        data: earlierPack,
        ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: ['environment'] },
        evaluationDate: EVAL_DATE,
      });
    expect(barcodeOnly()).toMatchObject({ effectiveStatus: 'unknown', needsOvalHint: false });
    earlierPack.observations.push({
      id: 'obs-earlier',
      productId: 'prod-a12',
      gtin: '2000000000121',
      observedAt: '2026-11-15T00:00:00Z',
      rawMark: 'DE BY-103 EG',
      normalizedMark: 'DE BY-103 EG',
      countryCode: 'DE',
      establishmentCode: 'BY-103',
      readMethod: 'manual_mark',
      confirmationStatus: 'confirmed',
      resolvedActorId: 'actor-klar',
      ambiguousCandidateActorIds: [],
      notes: null,
    });
    expect(barcodeOnly()).toMatchObject({
      effectiveStatus: 'unknown',
      needsOvalHint: true,
      gaps: ['Kein konkreter Herstellungs- oder Abfüllbetrieb für diese Packung belegt.'],
    });

    // Adding unchecked 'labor' -> unknown!
    const grayRes = evaluateProduct({
      gtin: '2000000000121',
      data,
      ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: ['environment', 'labor'] },
      evaluationDate: EVAL_DATE,
    });
    expect(grayRes.effectiveStatus).toBe('unknown');

    // Zero active criteria -> NEVER green!
    const zeroCriteriaRes = evaluateProduct({
      gtin: '2000000000121',
      data,
      ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: [] },
      evaluationDate: EVAL_DATE,
    });
    expect(zeroCriteriaRes.effectiveStatus).toBe('unknown');

    const evaluateCheck = (input: SnapshotData, evaluationDate = EVAL_DATE) =>
      evaluateProduct({
        gtin: '2000000000121',
        data: input,
        evaluationDate,
        ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: ['environment'] },
      });
    const noProof = structuredClone(data);
    noProof.statementEvidence.pop();
    expect(evaluateCheck(noProof).effectiveStatus).toBe('unknown');
    const disputed = structuredClone(data);
    disputed.statementEvidence.push({
      statementType: 'check_record',
      statementId: 'chk-env',
      evidenceId: 'ev-pal',
      stance: 'disputes',
    });
    expect(evaluateCheck(disputed).effectiveStatus).toBe('unknown');
    for (const change of [
      { periodStart: '2026-12-01T00:00:00Z' },
      { periodEnd: null },
      { periodEnd: '2024-10-01T00:00:00Z', periodStart: '2021-10-01T00:00:00Z' },
      { sourceVersion: null },
      { coverageScope: ' ' },
      { checkedAt: '2027-01-01T00:00:00Z' },
    ]) {
      const altered = structuredClone(data);
      Object.assign(altered.checkRecords[0]!, change);
      expect(evaluateCheck(altered).effectiveStatus, JSON.stringify(change)).toBe('unknown');
    }
    expect(evaluateCheck(data, '2026-12-31T23:59:59Z').effectiveStatus).toBe('clear');
    expect(evaluateCheck(data, '2027-01-01T00:00:00Z').effectiveStatus).toBe('stale');
  });

  it('A13: expired check becomes stale with date; retracted evidence immediately re-evaluates without stale', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a13',
      gtin: '2000000000138',
      name: 'Altes Prüfprodukt',
      brandText: 'Altmarke',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push({
      id: 'actor-alt',
      kind: 'legal_entity',
      name: 'Altmarke GmbH',
      legalForm: 'GmbH',
      seat: 'Köln',
      companySize: 'medium',
      externalIds: {},
      aliases: [],
    });
    data.evidence.push(makeEvidence('ev-pal'), makeEvidence('ev-chk'));
    data.productActorLinks.push(
      {
        id: 'pal-a13-b',
        productId: 'prod-a13',
        observationId: null,
        actorId: 'actor-alt',
        role: 'brand_owned_by',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-05-10T00:00:00Z',
        recheckBy: '2027-05-10T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
      {
        id: 'pal-a13-f',
        productId: 'prod-a13',
        observationId: null,
        actorId: 'actor-alt',
        role: 'manufactured_by',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-05-10T00:00:00Z',
        recheckBy: '2027-05-10T00:00:00Z',
        evidenceStatus: 'confirmed',
      }
    );
    data.checkRecords.push({
      id: 'chk-a13',
      actorId: 'actor-alt',
      criterion: 'environment',
      periodStart: '2023-05-01T00:00:00Z',
      periodEnd: '2026-05-01T00:00:00Z',
      sourceVersion: '2026-05',
      coverageScope: 'Umweltregister',
      gaps: [],
      outcome: 'no_findings',
      checkedAt: '2026-05-10T00:00:00Z',
      recheckBy: '2026-08-10T00:00:00Z', // Expired before 2026-12-20!
    });
    data.statementEvidence.push(
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a13-b',
        evidenceId: 'ev-pal',
        stance: 'supports',
      },
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a13-f',
        evidenceId: 'ev-pal',
        stance: 'supports',
      },
      {
        statementType: 'check_record',
        statementId: 'chk-a13',
        evidenceId: 'ev-chk',
        stance: 'supports',
      }
    );

    const staleRes = evaluateProduct({
      gtin: '2000000000138',
      data,
      ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: ['environment'] },
      evaluationDate: EVAL_DATE,
    });
    expect(staleRes.effectiveStatus).toBe('stale');
    expect(staleRes.stalePriorStatus).toBe('clear');
    expect(staleRes.primaryReason).toContain('Mai 2026');

    // Now explicitly retract the check evidence -> must re-evaluate to unknown (NOT stale)
    data.evidence[1]!.retractedAt = '2026-12-19T00:00:00Z';
    const retractedRes = evaluateProduct({
      gtin: '2000000000138',
      data,
      ruleProfile: { ...DEFAULT_RULE_PROFILE, activeCriteria: ['environment'] },
      evaluationDate: EVAL_DATE,
    });
    expect(retractedRes.effectiveStatus).toBe('unknown');
  });

  it('A14: sold brand does not inherit former parent or sister events, nor consolidation-only events; historical context stays visible', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a14',
      gtin: '2000000000145',
      name: 'Verkaufte Marke Tee',
      brandText: 'Teeblatt',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push(
      {
        id: 'actor-brand',
        kind: 'legal_entity',
        name: 'Teeblatt GmbH',
        legalForm: 'GmbH',
        seat: 'Hamburg',
        companySize: 'medium',
        externalIds: {},
        aliases: [],
      },
      {
        id: 'actor-old-parent',
        kind: 'group',
        name: 'AltKonzern AG',
        legalForm: 'AG',
        seat: 'Berlin',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      },
      {
        id: 'actor-new-parent',
        kind: 'group',
        name: 'NeuHolding AG',
        legalForm: 'AG',
        seat: 'München',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      },
      {
        id: 'actor-sister',
        kind: 'legal_entity',
        name: 'Schwesterfirma GmbH',
        legalForm: 'GmbH',
        seat: 'München',
        companySize: 'medium',
        externalIds: {},
        aliases: [],
      }
    );
    data.evidence.push(makeEvidence('ev-1'));
    data.productActorLinks.push({
      id: 'pal-a14',
      productId: 'prod-a14',
      observationId: null,
      actorId: 'actor-brand',
      role: 'brand_owned_by',
      validFrom: '2015-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-12-01T00:00:00Z',
      recheckBy: '2027-06-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.actorRelationships.push(
      // Historical relationship (sold in 2025)
      {
        id: 'rel-old',
        sourceActorId: 'actor-brand',
        role: 'controlled_by',
        targetActorId: 'actor-old-parent',
        validFrom: '2015-01-01T00:00:00Z',
        validTo: '2025-06-30T00:00:00Z',
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
      // Current consolidation-only to new parent (no confirmed control -> no inheritance)
      {
        id: 'rel-consol',
        sourceActorId: 'actor-brand',
        role: 'consolidated_by',
        targetActorId: 'actor-new-parent',
        validFrom: '2025-07-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
      // Sister company also under new parent
      {
        id: 'rel-sister',
        sourceActorId: 'actor-sister',
        role: 'controlled_by',
        targetActorId: 'actor-new-parent',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      }
    );
    data.events.push(
      {
        id: 'evt-old-parent',
        actorId: 'actor-old-parent',
        category: 'environment',
        eventType: 'fine',
        title: 'Verstoß AltKonzern',
        summary: 'Verstoß beim früheren Konzern',
        location: 'Berlin',
        occurredOn: '2026-01-01T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'final_ruling',
        remediationNote: null,
        donation: null,
        retractedAt: null,
      },
      {
        id: 'evt-sister',
        actorId: 'actor-sister',
        category: 'labor',
        eventType: 'fine',
        title: 'Verstoß Schwester',
        summary: 'Verstoß bei Schwesterfirma',
        location: 'München',
        occurredOn: '2026-02-01T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'final_ruling',
        remediationNote: null,
        donation: null,
        retractedAt: null,
      }
    );
    data.statementEvidence.push(
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a14',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-old',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-consol',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-sister',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'event',
        statementId: 'evt-old-parent',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      { statementType: 'event', statementId: 'evt-sister', evidenceId: 'ev-1', stance: 'supports' }
    );

    const res = evaluateProduct({
      gtin: '2000000000145',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(res.hits).toHaveLength(0);
    expect(res.effectiveStatus).toBe('unknown');
    // Historical parent preserved in detail view with isHistoricalOnly: true
    expect(
      res.involvedActors.some((a) => a.actorId === 'actor-old-parent' && a.isHistoricalOnly)
    ).toBe(true);
  });

  it('A15 & A16: private donations, neutral registry entries, and unconfirmed allegations trigger no warning; distinct donations remain separate', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a15',
      gtin: '2000000000152',
      name: 'Hinweisfall Limo',
      brandText: 'Klarwasser',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push({
      id: 'actor-klarwasser',
      kind: 'legal_entity',
      name: 'Klarwasser GmbH',
      legalForm: 'GmbH',
      seat: 'Berlin',
      companySize: 'large',
      externalIds: {},
      aliases: [],
    });
    data.evidence.push(makeEvidence('ev-1'));
    data.productActorLinks.push({
      id: 'pal-a15',
      productId: 'prod-a15',
      observationId: null,
      actorId: 'actor-klarwasser',
      role: 'brand_owned_by',
      validFrom: '2020-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-12-01T00:00:00Z',
      recheckBy: '2027-06-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.events.push(
      {
        id: 'evt-priv-don',
        actorId: 'actor-klarwasser',
        category: 'political_donation',
        eventType: 'donation',
        title: 'Privatspende',
        summary: 'Private Spende einer Einzelperson',
        location: 'Berlin',
        occurredOn: '2026-07-27T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'official_disclosure',
        remediationNote: null,
        donation: {
          amountCents: 4000000,
          currency: 'EUR',
          recipient: 'Partei A',
          reportType: 'single_major_donation',
          sourceKey: 'dip-priv',
          donorKind: 'private_individual',
        },
        retractedAt: null,
      },
      {
        id: 'evt-lobby',
        actorId: 'actor-klarwasser',
        category: 'lobbying',
        eventType: 'lobby_registry',
        title: 'Lobbyregister-Eintrag',
        summary: 'Registriert im Lobbyregister des Bundestags.',
        location: 'Berlin',
        occurredOn: '2026-10-02T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'neutral_registry',
        remediationNote: null,
        donation: null,
        retractedAt: null,
      },
      {
        id: 'evt-allegation',
        actorId: 'actor-klarwasser',
        category: 'environment',
        eventType: 'media_report',
        title: 'Unbestätigter Medienvorwurf',
        summary: 'Bericht ohne behördliche Feststellung.',
        location: 'Berlin',
        occurredOn: '2026-11-01T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'allegation',
        remediationNote: null,
        donation: null,
        retractedAt: null,
      },
      // A16: Two corporate donations same day & same amount to different recipients
      {
        id: 'evt-corp-don-a',
        actorId: 'actor-klarwasser',
        category: 'political_donation',
        eventType: 'donation',
        title: 'Großspende an Partei A',
        summary: '38.150 EUR an Partei A (DIP 21/8910, S. 2)',
        location: 'Berlin',
        occurredOn: '2026-07-27T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'official_disclosure',
        remediationNote: null,
        donation: {
          amountCents: 3815000,
          currency: 'EUR',
          recipient: 'Partei A',
          reportType: 'single_major_donation',
          sourceKey: 'dip-21-8910-p2-a',
          donorKind: 'legal_entity',
        },
        retractedAt: null,
      },
      {
        id: 'evt-corp-don-b',
        actorId: 'actor-klarwasser',
        category: 'political_donation',
        eventType: 'donation',
        title: 'Großspende an Partei B',
        summary: '38.150 EUR an Partei B (DIP 21/8910, S. 2)',
        location: 'Berlin',
        occurredOn: '2026-07-27T00:00:00Z',
        periodStart: null,
        periodEnd: null,
        proceduralStatus: 'official_disclosure',
        remediationNote: null,
        donation: {
          amountCents: 3815000,
          currency: 'EUR',
          recipient: 'Partei B',
          reportType: 'single_major_donation',
          sourceKey: 'dip-21-8910-p2-b',
          donorKind: 'legal_entity',
        },
        retractedAt: null,
      }
    );
    for (const evt of data.events) {
      data.statementEvidence.push({
        statementType: 'event',
        statementId: evt.id,
        evidenceId: 'ev-1',
        stance: 'supports',
      });
    }
    data.statementEvidence.push({
      statementType: 'product_actor_link',
      statementId: 'pal-a15',
      evidenceId: 'ev-1',
      stance: 'supports',
    });

    const res = evaluateProduct({
      gtin: '2000000000152',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(res.hits).toHaveLength(0); // Zero orange/red under default profile!
    // Private donation excluded from company infoNotes; both corporate donations kept distinct
    const donationInfos = res.infoNotes.filter((n) => n.ruleId === 'info:political_donation');
    expect(donationInfos).toHaveLength(2);
    const donation = data.events.find((e) => e.id === 'evt-corp-don-a')!;
    const donationResult = () =>
      evaluateProduct({
        gtin: '2000000000152',
        data,
        evaluationDate: EVAL_DATE,
        ruleProfile: {
          ...DEFAULT_RULE_PROFILE,
          donationExclusions: [
            { id: 'rule', recipient: 'Partei A', minAmountCents: 1, lookbackMonths: 60 },
          ],
        },
      });
    expect(donationResult().effectiveStatus).toBe('avoid');
    for (const status of ['allegation', 'overturned', 'neutral_registry'] as const) {
      donation.proceduralStatus = status;
      expect(donationResult().hits).toHaveLength(0);
    }
    expect(donationInfos.map((d) => d.eventId).sort()).toEqual([
      'evt-corp-don-a',
      'evt-corp-don-b',
    ]);
  });

  it('A17: personal override takes display priority while preserving automatic warning; removing override restores warning', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a17',
      gtin: '2000000000176',
      name: 'Überschriebenes Produkt',
      brandText: 'Marke X',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push({
      id: 'actor-x',
      kind: 'legal_entity',
      name: 'Marke X GmbH',
      legalForm: 'GmbH',
      seat: 'Berlin',
      companySize: 'large',
      externalIds: {},
      aliases: [],
    });
    data.evidence.push(makeEvidence('ev-1'));
    data.productActorLinks.push({
      id: 'pal-a17',
      productId: 'prod-a17',
      observationId: null,
      actorId: 'actor-x',
      role: 'brand_owned_by',
      validFrom: '2020-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-12-01T00:00:00Z',
      recheckBy: '2027-06-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.events.push({
      id: 'evt-a17',
      actorId: 'actor-x',
      category: 'environment',
      eventType: 'fine',
      title: 'Neuer Umweltverstoß',
      summary: 'Bestätigter Umweltverstoß',
      location: 'Berlin',
      occurredOn: '2026-10-01T00:00:00Z',
      periodStart: null,
      periodEnd: null,
      proceduralStatus: 'final_ruling',
      remediationNote: null,
      donation: null,
      retractedAt: null,
    });
    data.statementEvidence.push(
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a17',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      { statementType: 'event', statementId: 'evt-a17', evidenceId: 'ev-1', stance: 'supports' }
    );

    const overrideDecision: PersonalDecision = {
      id: 'dec-override',
      targetType: 'product',
      targetId: '2000000000176',
      decisionKind: 'override_status',
      overrideStatus: 'clear',
      donationRule: null,
      note: 'Für mich okay trotz Hinweis',
      createdAt: '2026-09-01T00:00:00Z',
      updatedAt: '2026-09-01T00:00:00Z',
    };

    const withOverride = evaluateProduct({
      gtin: '2000000000176',
      data,
      personalDecisions: [overrideDecision],
      evaluationDate: EVAL_DATE,
    });
    expect(withOverride.isPersonalOverride).toBe(true);
    expect(withOverride.effectiveStatus).toBe('clear');
    expect(withOverride.automaticStatus).toBe('concern'); // New warning stays visible!
    expect(withOverride.hits).toHaveLength(1);

    // Remove override -> automatic warning immediately applies
    const withoutOverride = evaluateProduct({
      gtin: '2000000000176',
      data,
      personalDecisions: [],
      evaluationDate: EVAL_DATE,
    });
    expect(withoutOverride.isPersonalOverride).toBe(false);
    expect(withoutOverride.effectiveStatus).toBe('concern');
  });

  it('A18: confirmed facility stays visible when ownership is disputed or cyclic, and no warning is inherited through broken paths', () => {
    const data = emptyData();
    data.products.push({
      id: 'prod-a18',
      gtin: '2000000000183',
      name: 'Kreislauf-Joghurt',
      brandText: 'Zyklus',
      source: 'test',
      sourceUpdatedAt: null,
    });
    data.actors.push(
      {
        id: 'fac-a18',
        kind: 'facility',
        name: 'Werk Mitte GmbH',
        legalForm: 'GmbH',
        seat: 'Kassel',
        companySize: 'medium',
        externalIds: { health_mark: 'DE HE-555 EG' },
        aliases: [],
      },
      {
        id: 'hold-a',
        kind: 'group',
        name: 'Holding A',
        legalForm: 'AG',
        seat: 'Frankfurt',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      },
      {
        id: 'hold-disputed',
        kind: 'group',
        name: 'Strittige Holding B',
        legalForm: 'AG',
        seat: 'Berlin',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      }
    );
    data.evidence.push(makeEvidence('ev-1'), makeEvidence('ev-dispute'));
    data.productActorLinks.push({
      id: 'pal-a18',
      productId: 'prod-a18',
      observationId: null,
      actorId: 'fac-a18',
      role: 'last_handled_by',
      validFrom: '2022-01-01T00:00:00Z',
      validTo: null,
      checkedAt: '2026-12-01T00:00:00Z',
      recheckBy: '2027-06-01T00:00:00Z',
      evidenceStatus: 'confirmed',
    });
    data.actorRelationships.push(
      // Cycle: fac-a18 -> hold-a -> fac-a18
      {
        id: 'rel-cyc-1',
        sourceActorId: 'fac-a18',
        role: 'controlled_by',
        targetActorId: 'hold-a',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
      {
        id: 'rel-cyc-2',
        sourceActorId: 'hold-a',
        role: 'controlled_by',
        targetActorId: 'fac-a18',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
        evidenceStatus: 'confirmed',
      },
      // Disputed ownership to hold-disputed
      {
        id: 'rel-disp',
        sourceActorId: 'fac-a18',
        role: 'owned_by',
        targetActorId: 'hold-disputed',
        validFrom: '2022-01-01T00:00:00Z',
        validTo: null,
        checkedAt: '2026-12-01T00:00:00Z',
        recheckBy: '2027-06-01T00:00:00Z',
        evidenceStatus: 'disputed',
      }
    );
    data.events.push({
      id: 'evt-disputed-parent',
      actorId: 'hold-disputed',
      category: 'environment',
      eventType: 'fine',
      title: 'Verstoß bei strittiger Holding',
      summary: 'Darf nicht über strittigen Pfad geerbt werden.',
      location: 'Berlin',
      occurredOn: '2026-06-01T00:00:00Z',
      periodStart: null,
      periodEnd: null,
      proceduralStatus: 'final_ruling',
      remediationNote: null,
      donation: null,
      retractedAt: null,
    });
    data.statementEvidence.push(
      {
        statementType: 'product_actor_link',
        statementId: 'pal-a18',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-cyc-1',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-cyc-2',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-disp',
        evidenceId: 'ev-1',
        stance: 'supports',
      },
      {
        statementType: 'actor_relationship',
        statementId: 'rel-disp',
        evidenceId: 'ev-dispute',
        stance: 'disputes',
      },
      {
        statementType: 'event',
        statementId: 'evt-disputed-parent',
        evidenceId: 'ev-1',
        stance: 'supports',
      }
    );

    const res = evaluateProduct({
      gtin: '2000000000183',
      data,
      evaluationDate: EVAL_DATE,
    });
    expect(res.effectiveStatus).toBe('unknown');
    expect(res.hits).toHaveLength(0); // Did not inherit warning from disputed parent!
    expect(
      res.involvedActors.some((a) => a.actorId === 'fac-a18' && a.evidenceStatus === 'confirmed')
    ).toBe(true);
    expect(res.gaps.some((g) => g.includes('Kreis in der Kontrollkette'))).toBe(true);
    data.events[0]!.actorId = 'hold-a';
    const input = { gtin: '2000000000183', data, evaluationDate: EVAL_DATE };
    expect(evaluateProduct(input).hits).toHaveLength(0);
    expect(
      evaluateProduct({
        ...input,
        ruleProfile: {
          ...DEFAULT_RULE_PROFILE,
          excludedActorIds: ['hold-a'],
        },
      }).hits
    ).toHaveLength(0);
    data.actorRelationships[1]!.evidenceStatus = 'revoked';
    expect(evaluateProduct(input).effectiveStatus).toBe('concern');
    expect(res.gaps.some((g) => g.includes('Widersprüchliche'))).toBe(true);
  });
});
