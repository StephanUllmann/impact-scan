import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { DEFAULT_RULE_PROFILE, DEFAULT_TOPICS, type EvaluationResult } from '@impact-scan/shared';
import { getAnswer } from '../src/components/answer.js';
import { provisionalEvaluation } from '../src/services/snapshotSync.js';
import { getLocalDb, getRuleProfile } from '../src/storage/db.js';

const firm: EvaluationResult['involvedActors'][number] = {
  actorId: 'a',
  actorName: 'Firma',
  kind: 'legal_entity',
  companySize: 'large',
  role: 'brand_owned_by',
  isDirect: true,
  evidenceStatus: 'confirmed',
  isHistoricalOnly: false,
  path: [],
  evidenceIds: [],
};

function answer(change: Partial<EvaluationResult>) {
  const evaluation: EvaluationResult = {
    gtin: '1',
    productName: null,
    automaticStatus: 'unknown',
    effectiveStatus: change.automaticStatus ?? 'unknown',
    isPersonalOverride: false,
    personalOverrideNote: null,
    primaryReason: 'Grund',
    hits: [],
    infoNotes: [],
    gaps: [],
    involvedActors: [],
    evidenceIds: [],
    checkedScope: ['topic:petro'],
    earliestExpiry: null,
    stalePriorStatus: null,
    staleLastCheckedAt: null,
    needsOvalHint: false,
    ruleVersion: '',
    evaluatedAt: '',
    ...change,
  };
  return getAnswer({ evaluation, syncState: 'synced' }, DEFAULT_TOPICS);
}

const hit = (ruleId: string, summary: string) => ({
  severity: 'avoid' as const,
  ruleId,
  summary,
  actorId: 'a',
  actorName: 'Firma',
  directRole: 'brand_owned_by' as const,
  isDirect: true,
  eventId: null,
  eventDate: null,
  remediationNote: null,
  path: [],
  evidenceIds: [],
});

it('separates a checked no, nothing known and unclear', () => {
  expect(answer({ automaticStatus: 'clear' }).kind).toBe('no');
  expect(answer({ involvedActors: [firm] }).kind).toBe('none');
  expect(answer({}).kind).toBe('unclear');
  expect(answer({ involvedActors: [{ ...firm, evidenceStatus: 'candidate' }] }).kind).toBe(
    'unclear'
  );
  // Nothing was evaluated locally yet, so the known company proves nothing.
  expect(answer({ involvedActors: [firm], checkedScope: [] }).kind).toBe('unclear');
  expect(
    answer({ automaticStatus: 'stale', stalePriorStatus: 'avoid', involvedActors: [firm] }).kind
  ).toBe('unclear');
});

it('shows at most two reasons, prefers different topics, and backfills within the same topic', () => {
  const mixed = answer({
    automaticStatus: 'avoid',
    hits: [
      hit('topic:petro', 'Öl'),
      hit('topic:petro', 'Gas'),
      hit('topic:far_right', 'Spende'),
      hit('concern:labor', 'Urteil'),
    ],
  });
  expect(mixed.reasons.map((r) => r.text)).toEqual(['Öl', 'Spende']);
  expect(mixed.moreCount).toBe(2);

  const sameTopic = answer({
    automaticStatus: 'avoid',
    hits: [hit('topic:petro', 'Öl'), hit('topic:petro', 'Gas')],
  });
  expect(sameTopic.reasons.map((r) => r.text)).toEqual(['Öl', 'Gas']);
  expect(sameTopic.moreCount).toBe(0);
});

it('keeps the automatic answer visible next to a personal one', () => {
  const result = answer({
    automaticStatus: 'avoid',
    effectiveStatus: 'clear',
    isPersonalOverride: true,
  });
  expect(result.kind).toBe('no');
  expect(result.reasons).toEqual([{ text: 'Die Daten sagen: Ja' }]);
});

it('switches the new topics on for profiles saved before topics existed', async () => {
  const { topics: _, ...old } = { ...DEFAULT_RULE_PROFILE, activeCriteria: ['labor'] };
  await (await getLocalDb()).put('meta', { key: 'ruleProfile', value: old });
  expect((await getRuleProfile()).activeCriteria).toEqual([
    'topic:far_right',
    'topic:russia_war',
    'topic:petro',
    'labor',
  ]);
});

it('preserves default-topic avoid verdicts in provisionalEvaluation, but withholds server exclusions and customized topics', () => {
  const baseEval: EvaluationResult = {
    gtin: '2000000000206',
    productName: 'Musterkeks',
    automaticStatus: 'avoid',
    effectiveStatus: 'avoid',
    isPersonalOverride: false,
    personalOverrideNote: null,
    primaryReason: 'Konzern fördert Erdöl',
    hits: [hit('topic:petro', 'Konzern fördert Erdöl')],
    infoNotes: [],
    gaps: [],
    involvedActors: [firm],
    evidenceIds: [],
    checkedScope: [...DEFAULT_RULE_PROFILE.activeCriteria],
    earliestExpiry: null,
    stalePriorStatus: null,
    staleLastCheckedAt: null,
    needsOvalHint: false,
    ruleVersion: DEFAULT_RULE_PROFILE.ruleVersion,
    evaluatedAt: '2026-12-20T10:00:00Z',
  };

  // Default profile keeps the server's default-topic avoid hit.
  expect(provisionalEvaluation(baseEval, DEFAULT_RULE_PROFILE, [])?.automaticStatus).toBe('avoid');

  // Server personal-exclusion avoid hit is still withheld before local sync.
  const serverExclusion = { ...baseEval, hits: [hit('exclusion:actor:a', 'Ausschluss')] };
  expect(provisionalEvaluation(serverExclusion, DEFAULT_RULE_PROFILE, [])?.automaticStatus).toBe(
    'unknown'
  );

  // Customized local topics withhold the server verdict until local snapshot evaluation.
  const customProfile = {
    ...DEFAULT_RULE_PROFILE,
    topics: DEFAULT_TOPICS.map((t) => (t.id === 'petro' ? { ...t, actorIds: ['a'] } : t)),
  };
  expect(provisionalEvaluation(baseEval, customProfile, [])?.automaticStatus).toBe('unknown');
});
