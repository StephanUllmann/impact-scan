import {
  donationRules,
  indexChecks,
  matchesCriterion,
  requiredChecks,
  verifiedExpiry,
} from './checks.js';
import { indexEvidence, type EvidenceIndex } from './evidence.js';
import {
  DEFAULT_RULE_PROFILE,
  type PersonalDecision,
  type RelationshipRole,
  type RuleProfile,
  type Topic,
} from './schemas.js';
import { COVERAGE_CATEGORIES } from './phase3.js';
import {
  activeTopics,
  formatCriterionDe,
  supportedTopicId,
  topicCriterion,
  topicReason,
} from './topics.js';
import type { CheckRecord, EvaluationResult, EventRecord, SnapshotData } from './schemas.js';
import { parseIsoMs } from './validity.js';

export type CategoryCoverageStatus = 'covered' | 'partial' | 'expired' | 'uncovered';

export interface CategoryCoverageSummary {
  category: string;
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

export interface CoverageOptions {
  ruleProfile?: RuleProfile;
  personalDecisions?: PersonalDecision[];
}

const categoryOf = (criterion: string) =>
  criterion.startsWith('topic:') ? criterion : criterion.split(':')[0];

function buildCategorySummary(
  category: string,
  topics: Topic[],
  requirements: Map<string, Map<string, number>>,
  checks: Map<string, CheckRecord[]>,
  events: EventRecord[],
  getEvidenceFor: EvidenceIndex['getEvidenceFor'],
  evalMs: number,
  defaultMonths: number
): CategoryCoverageSummary {
  let coveredCount = 0;
  let expiredCount = 0;
  let partialCount = 0;
  let latestCheckedMs: number | null = null;
  let latestCheckedAt: string | null = null;
  let earliestExpiryMs: number | null = null;
  let earliestExpiry: string | null = null;
  const sourceVersions = new Set<string>();
  const gaps = new Set<string>();

  for (const [actorId, required] of requirements) {
    const actorChecks = checks.get(actorId) ?? [];
    const scope = [...required].filter(([key]) => categoryOf(key) === category);
    const latest = actorChecks.find((check) =>
      scope.length
        ? scope.every(([key]) => matchesCriterion(check, key))
        : categoryOf(check.criterion) === category
    );
    const months = scope.length
      ? Math.max(...scope.map(([, requiredMonths]) => requiredMonths))
      : defaultMonths;
    if (!latest) {
      continue;
    }

    if (latest.sourceVersion) sourceVersions.add(latest.sourceVersion);
    const chkMs = parseIsoMs(latest.checkedAt);
    if (chkMs !== null && (latestCheckedMs === null || chkMs > latestCheckedMs)) {
      latestCheckedMs = chkMs;
      latestCheckedAt = latest.checkedAt;
    }
    const proof = getEvidenceFor('check_record', latest.id);
    const expMs = verifiedExpiry(latest, months, evalMs, proof);
    if (expMs !== null && (earliestExpiryMs === null || expMs < earliestExpiryMs)) {
      earliestExpiryMs = expMs;
      earliestExpiry = new Date(expMs).toISOString();
    }
    for (const g of latest.gaps) gaps.add(g);

    if (expMs === null) {
      partialCount++;
      gaps.add('Beleg oder Prüfzeitraum unvollständig.');
    } else if (expMs <= evalMs) {
      expiredCount++;
    } else if (
      latest.outcome === 'incomplete' ||
      latest.outcome === 'failed' ||
      latest.gaps.length > 0
    ) {
      partialCount++;
    } else {
      coveredCount++;
    }
  }

  const label = formatCriterionDe(category, topics);
  const topic = topics.find((t) => topicCriterion(t.id) === category);
  let findingsCount = 0;
  let infoCount = 0;
  for (const ev of events) {
    if (!requirements.has(ev.actorId)) continue;
    const matchedTopic = topic ? topicReason(ev, topic) : null;
    if (topic ? !matchedTopic && supportedTopicId(ev) !== topic.id : ev.category !== category)
      continue;
    const proof = getEvidenceFor('event', ev.id);
    if (!proof.supports.length || proof.disputes.length) continue;
    const retractedMs = parseIsoMs(ev.retractedAt);
    if (retractedMs !== null && retractedMs <= evalMs) continue;
    const isFinding = topic
      ? Boolean(matchedTopic)
      : ev.proceduralStatus === 'final_ruling' ||
        ev.proceduralStatus === 'confirmed_violation' ||
        ev.proceduralStatus === 'remediated';
    if (isFinding) {
      findingsCount++;
    } else if (ev.proceduralStatus !== 'overturned') {
      infoCount++;
    }
  }

  const totalActors = requirements.size;
  const checkedActors = coveredCount + partialCount + expiredCount;

  let status: CategoryCoverageStatus;
  if (totalActors === 0 || checkedActors === 0) {
    status = 'uncovered';
    if (totalActors > 0 && gaps.size === 0) {
      gaps.add(`Noch keine geprüfte Quellenabdeckung für ${label}.`);
    }
  } else if (coveredCount === totalActors) {
    status = 'covered';
  } else if (coveredCount === 0 && partialCount === 0 && expiredCount > 0) {
    status = 'expired';
  } else {
    status = 'partial';
    if (checkedActors < totalActors) {
      gaps.add(
        `${totalActors - checkedActors} von ${totalActors} beteiligten Akteuren noch ohne Prüfung für ${label}.`
      );
    }
  }

  return {
    category,
    label,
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

function computeCoverage(
  data: SnapshotData,
  evaluationDate: string,
  actors: Map<string, RelationshipRole[] | undefined>,
  { ruleProfile = DEFAULT_RULE_PROFILE, personalDecisions = [] }: CoverageOptions
) {
  const evalMs = parseIsoMs(evaluationDate) ?? Date.now();
  const checks = indexChecks(data.checkRecords);
  const { getEvidenceFor } = indexEvidence(data, '', evalMs);
  const rules = donationRules(ruleProfile, personalDecisions);
  const requirements = new Map<string, Map<string, number>>();
  for (const [id, roles] of actors) requirements.set(id, requiredChecks(ruleProfile, rules, roles));
  const categories = [
    ...activeTopics(ruleProfile).map((t) => topicCriterion(t.id)),
    ...COVERAGE_CATEGORIES,
  ];
  return categories.map((category) =>
    buildCategorySummary(
      category,
      ruleProfile.topics,
      requirements,
      checks,
      data.events,
      getEvidenceFor,
      evalMs,
      ruleProfile.violationLookbackMonths
    )
  );
}

export function computeProductCategoryCoverage(
  evaluation: EvaluationResult,
  data: SnapshotData,
  evaluationDate: string,
  options: CoverageOptions = {}
): CategoryCoverageSummary[] {
  const actors = new Map<string, RelationshipRole[]>();
  for (const actor of evaluation.involvedActors) {
    if (
      actor.isHistoricalOnly ||
      actor.evidenceStatus !== 'confirmed' ||
      actor.role === 'consolidated_by'
    )
      continue;
    const roles = actors.get(actor.actorId) ?? [];
    roles.push(actor.role);
    actors.set(actor.actorId, roles);
  }
  return computeCoverage(data, evaluationDate, actors, options);
}

export function computeSnapshotCategoryCoverage(
  data: SnapshotData,
  evaluationDate: string,
  options: CoverageOptions = {}
): CategoryCoverageSummary[] {
  return computeCoverage(
    data,
    evaluationDate,
    new Map(data.actors.map((a) => [a.id, undefined])),
    options
  );
}
