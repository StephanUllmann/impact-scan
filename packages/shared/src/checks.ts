import type { EvidenceIndex } from './evidence.js';
import {
  DEFAULT_TOPICS,
  type CheckRecord,
  type DonationExclusionRule,
  type PersonalDecision,
  type RelationshipRole,
  type RuleProfile,
} from './schemas.js';
import { activeTopics } from './topics.js';
import { coverageExpiry, parseIsoMs } from './validity.js';

export const MAJOR_DONATIONS = 'political_donation:major_35k';

export function donationRules(profile: RuleProfile, decisions: PersonalDecision[]) {
  return [
    ...profile.donationExclusions,
    ...decisions.flatMap((d) =>
      d.decisionKind === 'exclusion_donation' && d.donationRule ? [d.donationRule] : []
    ),
  ];
}

export function matchesDonationRole(rule: DonationExclusionRule, role: RelationshipRole) {
  return !rule.roles?.length || rule.roles.includes(role);
}

// A major-only check covers amounts strictly above EUR 35,000. The user's minimum is inclusive.
export function requiredChecks(
  profile: RuleProfile,
  rules: DonationExclusionRule[],
  roles?: RelationshipRole[]
) {
  const requirements = new Map(
    profile.activeCriteria.map((c) => [c, profile.violationLookbackMonths])
  );
  for (const topic of activeTopics(profile)) {
    const defaultRecipients = new Set(
      (DEFAULT_TOPICS.find((d) => d.id === topic.id)?.donationRecipients ?? []).map((r) =>
        r.trim().toLowerCase()
      )
    );
    const hasCustomRecipient = topic.donationRecipients.some((r) => {
      const clean = r.trim().toLowerCase();
      return clean && !defaultRecipients.has(clean);
    });
    if (hasCustomRecipient) {
      requirements.set(
        'political_donation',
        Math.max(requirements.get('political_donation') ?? 0, profile.violationLookbackMonths)
      );
    }
  }
  for (const rule of rules) {
    if (roles && !roles.some((role) => matchesDonationRole(rule, role))) continue;
    const criterion = rule.minAmountCents > 3_500_000 ? MAJOR_DONATIONS : 'political_donation';
    requirements.set(criterion, Math.max(requirements.get(criterion) ?? 0, rule.lookbackMonths));
  }
  return requirements;
}

export function indexChecks(records: CheckRecord[]) {
  const byActor = new Map<string, CheckRecord[]>();
  for (const check of records) {
    const list = byActor.get(check.actorId) ?? [];
    list.push(check);
    byActor.set(check.actorId, list);
  }
  for (const list of byActor.values()) {
    list.sort((a, b) => (parseIsoMs(b.checkedAt) ?? 0) - (parseIsoMs(a.checkedAt) ?? 0));
  }
  return byActor;
}

export function matchesCriterion(check: CheckRecord, criterion: string) {
  return (
    check.criterion === criterion ||
    (criterion === MAJOR_DONATIONS && check.criterion === 'political_donation')
  );
}

export function verifiedExpiry(
  check: CheckRecord,
  months: number,
  now: number,
  evidence: ReturnType<EvidenceIndex['getEvidenceFor']>
) {
  if (!evidence.supports.length || evidence.disputes.length) return null;
  // Lobbyregister is a point-in-time check, with no historical window.
  if (check.criterion === 'lobbying') {
    return coverageExpiry({ ...check, periodStart: check.periodEnd }, 0, now);
  }
  return coverageExpiry(check, months, now);
}
