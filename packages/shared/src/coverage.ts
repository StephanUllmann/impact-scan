import {
  COVERAGE_CATEGORIES,
  formatCategoryDe,
  type CoverageCategory,
} from './phase3.js';
import type {
  CheckRecord,
  EvaluationResult,
  EventRecord,
  SnapshotData,
} from './schemas.js';
import { isExpiredAt, parseIsoMs } from './validity.js';

export type CategoryCoverageStatus = 'covered' | 'partial' | 'expired' | 'uncovered';

export interface CategoryCoverageSummary {
  category: CoverageCategory;
  label: string;
  status: CategoryCoverageStatus;
  checkedActors: number;
  totalActors: number;
  latestCheckedAt: string | null;
  earliestExpiry: string | null;
  sourceVersions: string[];
  findingsCount: number;
  infoCount: number;
  gaps: string[];
}

function criterionMatchesCategory(criterion: string, category: CoverageCategory): boolean {
  if (criterion === category) return true;
  if (category === 'political_donation' && criterion.startsWith('political_donation:')) return true;
  if (category === 'environment' && criterion.startsWith('environment:')) return true;
  if (category === 'labor' && criterion.startsWith('labor:')) return true;
  if (category === 'lobbying' && criterion.startsWith('lobbying:')) return true;
  return false;
}

function buildCategorySummary(
  category: CoverageCategory,
  actorIds: string[],
  checkRecords: CheckRecord[],
  events: EventRecord[],
  evalMs: number
): CategoryCoverageSummary {
  const uniqueActorIds = Array.from(new Set(actorIds));
  const actorSet = new Set(uniqueActorIds);

  let coveredCount = 0;
  let expiredCount = 0;
  let partialCount = 0;
  let latestCheckedMs: number | null = null;
  let latestCheckedAt: string | null = null;
  let earliestExpiryMs: number | null = null;
  let earliestExpiry: string | null = null;
  const sourceVersions = new Set<string>();
  const gaps = new Set<string>();

  for (const actorId of uniqueActorIds) {
    const actorChecks = checkRecords
      .filter((c) => c.actorId === actorId && criterionMatchesCategory(c.criterion, category))
      .sort((a, b) => (parseIsoMs(b.checkedAt) ?? 0) - (parseIsoMs(a.checkedAt) ?? 0));

    const latest = actorChecks[0];
    if (!latest) {
      continue;
    }

    if (latest.sourceVersion) sourceVersions.add(latest.sourceVersion);
    const chkMs = parseIsoMs(latest.checkedAt);
    if (chkMs !== null && (latestCheckedMs === null || chkMs > latestCheckedMs)) {
      latestCheckedMs = chkMs;
      latestCheckedAt = latest.checkedAt;
    }
    const expMs = parseIsoMs(latest.recheckBy);
    if (expMs !== null && (earliestExpiryMs === null || expMs < earliestExpiryMs)) {
      earliestExpiryMs = expMs;
      earliestExpiry = latest.recheckBy;
    }
    for (const g of latest.gaps) gaps.add(g);

    if (isExpiredAt(latest.recheckBy, evalMs)) {
      expiredCount++;
    } else if (latest.outcome === 'incomplete' || latest.outcome === 'failed' || latest.gaps.length > 0) {
      partialCount++;
    } else {
      coveredCount++;
    }
  }

  let findingsCount = 0;
  let infoCount = 0;
  for (const ev of events) {
    if (!actorSet.has(ev.actorId)) continue;
    if (ev.category !== category) continue;
    const retractedMs = parseIsoMs(ev.retractedAt);
    if (retractedMs !== null && retractedMs <= evalMs) continue;
    if (
      ev.proceduralStatus === 'final_ruling' ||
      ev.proceduralStatus === 'confirmed_violation' ||
      ev.proceduralStatus === 'remediated'
    ) {
      findingsCount++;
    } else if (ev.proceduralStatus !== 'overturned') {
      infoCount++;
    }
  }

  const totalActors = uniqueActorIds.length;
  const checkedActors = coveredCount + partialCount + expiredCount;

  let status: CategoryCoverageStatus;
  if (totalActors === 0 || checkedActors === 0) {
    status = 'uncovered';
    if (totalActors > 0 && gaps.size === 0) {
      gaps.add(`Noch keine geprüfte Quellenabdeckung für ${formatCategoryDe(category)}.`);
    }
  } else if (coveredCount === totalActors) {
    status = 'covered';
  } else if (coveredCount === 0 && partialCount === 0 && expiredCount > 0) {
    status = 'expired';
  } else {
    status = 'partial';
    if (checkedActors < totalActors) {
      gaps.add(
        `${totalActors - checkedActors} von ${totalActors} beteiligten Akteuren noch ohne Prüfung für ${formatCategoryDe(category)}.`
      );
    }
  }

  return {
    category,
    label: formatCategoryDe(category),
    status,
    checkedActors,
    totalActors,
    latestCheckedAt,
    earliestExpiry,
    sourceVersions: Array.from(sourceVersions).sort(),
    findingsCount,
    infoCount,
    gaps: Array.from(gaps),
  };
}

/**
 * Computes per-category source coverage for the active (non-historical) actors of a scanned product.
 */
export function computeProductCategoryCoverage(
  evaluation: EvaluationResult,
  data: SnapshotData,
  evaluationDate: string
): CategoryCoverageSummary[] {
  const evalMs = parseIsoMs(evaluationDate) ?? Date.now();
  const activeActorIds = evaluation.involvedActors
    .filter((a) => !a.isHistoricalOnly)
    .map((a) => a.actorId);

  return COVERAGE_CATEGORIES.map((category) =>
    buildCategorySummary(category, activeActorIds, data.checkRecords, data.events, evalMs)
  );
}

/**
 * Computes per-category source coverage across all actors in the snapshot (for DataSyncView).
 */
export function computeSnapshotCategoryCoverage(
  data: SnapshotData,
  evaluationDate: string
): CategoryCoverageSummary[] {
  const evalMs = parseIsoMs(evaluationDate) ?? Date.now();
  const allActorIds = data.actors.map((a) => a.id);

  return COVERAGE_CATEGORIES.map((category) =>
    buildCategorySummary(category, allActorIds, data.checkRecords, data.events, evalMs)
  );
}
