import {
  formatCriterionDe,
  type EvaluationResult,
  type EvaluationStatus,
  type Topic,
} from '@impact-scan/shared';
import type { LocalScanEntry, ScanSyncState } from '../storage/db.js';

export type AnswerKind = 'yes' | 'no' | 'none' | 'unclear' | 'pending';

export interface Reason {
  text: string;
  /** Criterion such as `topic:petro` or `environment`; picks the pictogram. */
  criterion?: string;
  label?: string;
}

export interface Answer {
  kind: AnswerKind;
  word: string;
  /** Finishes the sentence, so a bare "Ja" is never read as "ja, kaufen". */
  meaning: string;
  reasons: Reason[];
  moreCount: number;
}

const WORDS: Record<AnswerKind, [word: string, meaning: string]> = {
  yes: ['Ja', 'Das unterstützt etwas, das du nicht willst.'],
  no: ['Nein', 'Alle deine Themen sind geprüft, kein Treffer.'],
  none: ['Nichts bekannt', 'Kein Treffer, aber noch nicht alles geprüft.'],
  unclear: ['Unklar', 'Dazu lässt sich noch nichts sagen.'],
  pending: ['Wird geprüft', 'Du kannst direkt weiterscannen.'],
};

function answer(kind: AnswerKind, reasons: Reason[] = [], moreCount = 0): Answer {
  const [word, meaning] = WORDS[kind];
  return { kind, word, meaning, reasons, moreCount };
}

export const pendingAnswer = () => answer('pending');

export function hitCriterion(ruleId: string): string | undefined {
  return ruleId.startsWith('topic:')
    ? ruleId
    : ruleId.startsWith('concern:')
      ? ruleId.slice(8)
      : undefined;
}

const STATUS_KIND: Record<EvaluationStatus, AnswerKind> = {
  avoid: 'yes',
  concern: 'yes',
  clear: 'no',
  unknown: 'unclear',
  stale: 'unclear',
};

function automaticAnswer(ev: EvaluationResult, topics: Topic[]): Answer {
  if (ev.automaticStatus === 'avoid' || ev.automaticStatus === 'concern') {
    // One reason per topic first, so two topics are never hidden behind one; backfill up to two.
    const byRule = new Map(ev.hits.map((h) => [h.ruleId, h] as const).reverse());
    const distinct = ev.hits.filter((h) => byRule.get(h.ruleId) === h);
    const ordered = [...distinct, ...ev.hits.filter((h) => !distinct.includes(h))];
    const reasons = ordered.slice(0, 2).map((h): Reason => {
      const criterion = hitCriterion(h.ruleId);
      return {
        text: h.summary,
        criterion,
        label: criterion && formatCriterionDe(criterion, topics),
      };
    });
    return answer(
      'yes',
      reasons.length ? reasons : [{ text: ev.primaryReason }],
      ev.hits.length - reasons.length
    );
  }
  if (ev.automaticStatus === 'clear') return answer('no');
  if (ev.stalePriorStatus) {
    return ev.stalePriorStatus === 'clear'
      ? answer('none', [{ text: ev.primaryReason }])
      : answer('unclear', [{ text: 'Früher gab es einen Treffer.' }, { text: ev.primaryReason }]);
  }
  const company = ev.involvedActors.find(
    (a) => a.evidenceStatus === 'confirmed' && !a.isHistoricalOnly && a.role !== 'consolidated_by'
  );
  // An empty scope means nothing was evaluated, so "nichts bekannt" would claim too much.
  return company && ev.checkedScope.length
    ? answer('none', [{ text: `Firma: ${company.actorName}` }])
    : answer('unclear', [{ text: ev.primaryReason }]);
}

const PENDING: Partial<Record<ScanSyncState, [word: string, meaning: string]>> = {
  pending_upload: ['Gemerkt', 'Wird geprüft, sobald du wieder Netz hast.'],
  retry_scheduled: ['Gemerkt', 'Der Abruf wird später wiederholt.'],
  auth_required: ['Gemerkt', 'Melde dich an, dann wird der Scan geprüft.'],
};

export function getAnswer(
  entry: Pick<LocalScanEntry, 'evaluation' | 'syncState'>,
  topics: Topic[]
): Answer {
  const ev = entry.evaluation;
  if (!ev) {
    if (entry.syncState === 'syncing') return pendingAnswer();
    const open = PENDING[entry.syncState];
    return open
      ? { ...answer('pending'), word: open[0], meaning: open[1] }
      : answer('unclear', [{ text: 'Die Prüfung ist noch offen.' }]);
  }
  const automatic = automaticAnswer(ev, topics);
  if (!ev.isPersonalOverride) return automatic;
  const own = answer(STATUS_KIND[ev.effectiveStatus]);
  return {
    ...own,
    meaning: 'Das ist deine eigene Einschätzung.',
    reasons: [
      ...(ev.personalOverrideNote ? [{ text: ev.personalOverrideNote }] : []),
      ...(automatic.kind === own.kind ? [] : [{ text: `Die Daten sagen: ${automatic.word}` }]),
    ],
  };
}
