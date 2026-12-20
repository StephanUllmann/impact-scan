import type { Answer } from './answer.js';
import { TopicTile } from './Pictogram.js';

export function ReasonList({ answer }: { answer: Answer }) {
  if (!answer.reasons.length) return null;
  return (
    <ul className="reasons">
      {answer.reasons.map((reason, idx) => (
        <li key={`${idx}-${reason.criterion ?? ''}-${reason.text}`}>
          {reason.criterion && <TopicTile criterion={reason.criterion} />}
          <span>
            <span className="reason-text">{reason.text}</span>
            {reason.label && <span className="reason-label">{reason.label}</span>}
          </span>
        </li>
      ))}
      {answer.moreCount > 0 && (
        <li className="reason-label">
          {answer.moreCount === 1
            ? 'und ein weiterer Grund'
            : `und ${answer.moreCount} weitere Gründe`}
        </li>
      )}
    </ul>
  );
}
