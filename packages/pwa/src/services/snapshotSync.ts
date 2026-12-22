import {
  DEFAULT_RULE_PROFILE,
  evaluateProduct,
  personalStatus,
  type EvaluationResult,
  parseHealthMark,
  type CurrentPackContext,
  collectEvidence,
  type PersonalDecision,
  type RuleProfile,
  type SnapshotPayload,
} from '@impact-scan/shared';
import {
  getActiveSnapshot,
  getRuleProfile,
  installVerifiedSnapshot,
  listLocalDecisions,
  listScanHistory,
  updateScanEntry,
} from '../storage/db.js';
import type { ImpactScanApiClient } from './api.js';

function buildCurrentPackFromMark(rawMark: string | null): CurrentPackContext | null {
  if (!rawMark || !rawMark.trim()) return null;
  const parsed = parseHealthMark(rawMark);
  if (!parsed.ok) return null;
  return {
    rawMark: parsed.mark.raw,
    normalizedMark: parsed.mark.normalized,
  };
}

export function localResult(
  snapshot: SnapshotPayload,
  gtin: string,
  rawMark: string | null,
  evaluationDate: string,
  ruleProfile: RuleProfile,
  personalDecisions: PersonalDecision[]
) {
  const evaluation = evaluateProduct({
    gtin,
    data: snapshot.data,
    ruleProfile,
    personalDecisions,
    evaluationDate,
    currentPack: buildCurrentPackFromMark(rawMark),
  });
  const evidence = collectEvidence(snapshot.data.evidence, evaluation.evidenceIds);
  return { evaluation, evidence };
}

// Before the first snapshot, a server answer can use a different profile. Do not
// present that verdict as a local evaluation while waiting for the source data.
export function provisionalEvaluation(
  evaluation: EvaluationResult | null,
  profile: RuleProfile,
  decisions: PersonalDecision[]
): EvaluationResult | null {
  if (!evaluation) return null;
  const { gtin, checkedScope, automaticStatus } = evaluation;
  const hasServerExclusionHit = evaluation.hits.some((h) => h.ruleId.startsWith('exclusion:'));
  const compatible =
    evaluation.ruleVersion === profile.ruleVersion &&
    profile.violationLookbackMonths === DEFAULT_RULE_PROFILE.violationLookbackMonths &&
    checkedScope.length === profile.activeCriteria.length &&
    profile.activeCriteria.every((c) => checkedScope.includes(c)) &&
    JSON.stringify(profile.topics) === JSON.stringify(DEFAULT_RULE_PROFILE.topics) &&
    !hasServerExclusionHit &&
    (automaticStatus !== 'avoid' || evaluation.hits.length > 0) &&
    !profile.excludedActorIds.length &&
    !profile.donationExclusions.length &&
    !decisions.some(
      (d) => d.decisionKind === 'exclusion_actor' || d.decisionKind === 'exclusion_donation'
    );
  if (compatible) return { ...evaluation, ...personalStatus(gtin, automaticStatus, decisions) };
  const reason = 'Lokale Regeln werden nach dem nächsten Datenabgleich ausgewertet.';
  return {
    ...evaluation,
    automaticStatus: 'unknown',
    ...personalStatus(gtin, 'unknown', decisions),
    primaryReason: reason,
    checkedScope: [],
    hits: [],
    gaps: Array.from(new Set([reason, ...evaluation.gaps])),
    staleLastCheckedAt: null,
    stalePriorStatus: null,
  };
}

export async function syncSnapshotFromServer(
  apiClient: ImpactScanApiClient,
  now: () => Date = () => new Date()
): Promise<{ updated: boolean; version: string | null }> {
  const current = await getActiveSnapshot();
  const remoteMeta = await apiClient.getSnapshotMeta();

  if (
    current &&
    current.meta.version === remoteMeta.version &&
    current.meta.sha256 === remoteMeta.sha256
  ) {
    return { updated: false, version: current.meta.version };
  }

  const fullPayload = await apiClient.getSnapshot();
  const installed = await installVerifiedSnapshot(fullPayload, now().toISOString());

  return { updated: true, version: installed.meta.version };
}

/**
 * Re-evaluates all completed/local history entries locally against the active snapshot,
 * active rule profile, and personal decisions (A11, A12, A17).
 */
export async function reevaluateHistoryLocally(now: () => Date = () => new Date()): Promise<void> {
  // Read the history first. If the person changes before the rules are read, these entries are
  // gone and the updates below do nothing, so one person's rules never rate another's scans.
  const history = await listScanHistory();
  const [snapshot, ruleProfile, decisions] = await Promise.all([
    getActiveSnapshot(),
    getRuleProfile(),
    listLocalDecisions(),
  ]);

  const evalDate = now().toISOString();

  for (const item of history) {
    if (item.syncState !== 'local_resolved' && item.syncState !== 'synced') {
      continue;
    }
    if (!snapshot) {
      const evaluation = provisionalEvaluation(item.evaluation, ruleProfile, decisions);
      await updateScanEntry(item.id, (current) =>
        current.rawMark === item.rawMark ? { ...current, evaluation } : current
      );
      continue;
    }
    const product = snapshot.data.products.find((p) => p.gtin === item.gtin);
    const result = localResult(snapshot, item.gtin, item.rawMark, evalDate, ruleProfile, decisions);
    await updateScanEntry(item.id, (current) =>
      current.rawMark === item.rawMark
        ? {
            ...current,
            revisions:
              current.evaluation &&
              (current.evaluation.effectiveStatus !== result.evaluation.effectiveStatus ||
                current.evaluation.primaryReason !== result.evaluation.primaryReason ||
                current.productName !== (product?.name ?? current.productName))
                ? [
                    ...(current.revisions ?? []),
                    {
                      changedAt: evalDate,
                      status: current.evaluation.effectiveStatus,
                      reason: current.evaluation.primaryReason,
                      productName: current.productName,
                    },
                  ]
                : current.revisions,
            catalogLookupStatus:
              product && current.catalogLookupStatus === 'off_not_found'
                ? 'local_hit'
                : current.catalogLookupStatus,
            productName: product?.name ?? item.productName,
            ...result,
          }
        : current
    );
  }
}
