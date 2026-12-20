import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { DEFAULT_RULE_PROFILE, DEFAULT_TOPICS, type EvaluationResult } from '@impact-scan/shared';
import { getAnswer } from '../src/components/answer.js';
import { getLocalDb, getRuleProfile } from '../src/storage/db.js';

const firm: EvaluationResult['involvedActors'][number] = {
  actorId: 'a', actorName: 'Firma', kind: 'legal_entity', companySize: 'large', role: 'brand_owned_by',
  isDirect: true, evidenceStatus: 'confirmed', isHistoricalOnly: false, path: [], evidenceIds: [],
};

function answer(change: Partial<EvaluationResult>) {
  const evaluation: EvaluationResult = {
    gtin: '1', productName: null, automaticStatus: 'unknown', effectiveStatus: change.automaticStatus ?? 'unknown',
    isPersonalOverride: false, personalOverrideNote: null, primaryReason: 'Grund', hits: [], infoNotes: [], gaps: [],
    involvedActors: [], evidenceIds: [], checkedScope: ['topic:petro'], earliestExpiry: null, stalePriorStatus: null,
    staleLastCheckedAt: null, needsOvalHint: false, ruleVersion: '', evaluatedAt: '', ...change,
  };
  return getAnswer({ evaluation, syncState: 'synced' }, DEFAULT_TOPICS);
}

const hit = (ruleId: string, summary: string) => ({
  severity: 'avoid' as const, ruleId, summary, actorId: 'a', actorName: 'Firma', directRole: 'brand_owned_by' as const,
  isDirect: true, eventId: null, eventDate: null, remediationNote: null, path: [], evidenceIds: [],
});

it('separates a checked no, nothing known and unclear', () => {
  expect(answer({ automaticStatus: 'clear' }).kind).toBe('no');
  expect(answer({ involvedActors: [firm] }).kind).toBe('none');
  expect(answer({}).kind).toBe('unclear');
  expect(answer({ involvedActors: [{ ...firm, evidenceStatus: 'candidate' }] }).kind).toBe('unclear');
  // Nothing was evaluated locally yet, so the known company proves nothing.
  expect(answer({ involvedActors: [firm], checkedScope: [] }).kind).toBe('unclear');
  expect(answer({ automaticStatus: 'stale', stalePriorStatus: 'avoid', involvedActors: [firm] }).kind).toBe('unclear');
});

it('shows at most two reasons and prefers different topics', () => {
  const result = answer({ automaticStatus: 'avoid', hits: [
    hit('topic:petro', 'Öl'), hit('topic:petro', 'Gas'), hit('topic:far_right', 'Spende'), hit('concern:labor', 'Urteil'),
  ] });
  expect(result.reasons.map(r => r.text)).toEqual(['Öl', 'Spende']);
  expect(result.moreCount).toBe(2);
});

it('keeps the automatic answer visible next to a personal one', () => {
  const result = answer({ automaticStatus: 'avoid', effectiveStatus: 'clear', isPersonalOverride: true });
  expect(result.kind).toBe('no');
  expect(result.reasons).toEqual([{ text: 'Die Daten sagen: Ja' }]);
});

it('switches the new topics on for profiles saved before topics existed', async () => {
  const { topics: _, ...old } = { ...DEFAULT_RULE_PROFILE, activeCriteria: ['labor'] };
  await (await getLocalDb()).put('meta', { key: 'ruleProfile', value: old });
  expect((await getRuleProfile()).activeCriteria).toEqual(['topic:far_right', 'topic:russia_war', 'topic:petro', 'labor']);
});
