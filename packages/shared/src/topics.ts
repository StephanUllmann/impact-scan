import { formatCategoryDe } from './phase3.js';
import type { EventRecord, RuleProfile, Topic } from './schemas.js';

export const topicCriterion = (topicId: string) => `topic:${topicId}`;

export function activeTopics(profile: RuleProfile): Topic[] {
  return profile.topics.filter((t) => profile.activeCriteria.includes(topicCriterion(t.id)));
}

export function formatCriterionDe(criterion: string, topics: Topic[]): string {
  return (
    topics.find((t) => topicCriterion(t.id) === criterion)?.label ?? formatCategoryDe(criterion)
  );
}

/**
 * Topic facts are 'other' events typed `support:<topic>` or `owner_support:<topic>`,
 * so a new topic needs no migration.
 * shortcut: an owner's acts hang on the owned company, so a sale needs the event retracted.
 * Add person actors once one owner controls several companies in the catalog.
 */
export function supportedTopicId(ev: EventRecord): string | null {
  return ev.category === 'other'
    ? (/^(?:owner_)?support:(.+)$/.exec(ev.eventType)?.[1] ?? null)
    : null;
}

export const isOwnerAct = (ev: EventRecord) => ev.eventType.startsWith('owner_');

/** A short reason when the event counts against the topic, otherwise null. Allegations never count. */
export function topicReason(ev: EventRecord, topic: Topic): string | null {
  const owner = isOwnerAct(ev) ? 'Eigentümer: ' : '';
  if (ev.category === 'political_donation') {
    if (!ev.donation || ev.proceduralStatus !== 'official_disclosure') return null;
    if (ev.donation.donorKind !== 'legal_entity' && !owner) return null;
    const recipient = ev.donation.recipient.trim().toLowerCase();
    return topic.donationRecipients.some((r) => r.trim().toLowerCase() === recipient)
      ? `${owner}Spende an ${ev.donation.recipient.trim()}`
      : null;
  }
  const proven = ['final_ruling', 'confirmed_violation', 'official_disclosure'].includes(
    ev.proceduralStatus
  );
  return proven && supportedTopicId(ev) === topic.id ? owner + ev.title : null;
}
