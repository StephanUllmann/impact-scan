import {
  Check,
  Clock,
  Ellipsis,
  Fuel,
  HardHat,
  Leaf,
  Minus,
  Shield,
  Tag,
  Vote,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { AnswerKind } from './answer.js';

const ANSWER_ICONS: Record<AnswerKind, LucideIcon> = {
  yes: X,
  no: Check,
  none: Minus,
  unclear: Ellipsis,
  pending: Clock,
};

const TOPIC_ICONS: Record<string, LucideIcon> = {
  'topic:far_right': Vote,
  'topic:russia_war': Shield,
  'topic:petro': Fuel,
  environment: Leaf,
  labor: HardHat,
};

export function AnswerMark({ kind, size }: { kind: AnswerKind; size: number }) {
  const Icon = ANSWER_ICONS[kind];
  return (
    <span className={`mark mark--${kind}`} style={{ width: size, height: size }} aria-hidden="true">
      <Icon size={size * 0.6} strokeWidth={2.5} />
    </span>
  );
}

export function TopicTile({ criterion }: { criterion?: string }) {
  const Icon = (criterion && TOPIC_ICONS[criterion]) || Tag;
  return (
    <span className="tile" aria-hidden="true">
      <Icon size={22} strokeWidth={2} />
    </span>
  );
}
