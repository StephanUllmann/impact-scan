import { RefreshCw } from 'lucide-react';
import type { Topic } from '@impact-scan/shared';
import type { LocalScanEntry } from '../storage/db.js';
import { getAnswer } from './answer.js';
import { AnswerMark } from './Pictogram.js';

interface HistoryViewProps {
  entries: LocalScanEntry[];
  topics: Topic[];
  isOnline: boolean;
  isSyncing: boolean;
  onSyncNow: () => Promise<void>;
  onSelectEntry: (entry: LocalScanEntry) => void;
}

function formatScanErrorDe(errorCode: string): string {
  if (/^(dnb|open_library|icecat|facts)_/.test(errorCode))
    return 'Katalog vorübergehend nicht erreichbar. Die Suche wird fortgesetzt.';
  switch (errorCode) {
    case 'off_network_or_timeout':
      return 'Open Food Facts vorübergehend nicht erreichbar – wird automatisch erneut versucht.';
    case 'off_rate_limited':
      return 'Abfragelimit bei Open Food Facts erreicht – wird später fortgesetzt.';
    case 'off_pending':
    case 'off_deferred':
      return 'Katalogabfrage noch offen – wird beim nächsten Abgleich fortgesetzt.';
    default:
      if (errorCode.startsWith('off_http_')) {
        return `Open Food Facts meldete Fehler (${errorCode.replace('off_http_', 'HTTP ')}) – wird später erneut versucht.`;
      }
      return errorCode;
  }
}

export function HistoryView({
  entries,
  topics,
  isOnline,
  isSyncing,
  onSyncNow,
  onSelectEntry,
}: HistoryViewProps) {
  const openEntries = entries.filter(
    (e) =>
      e.syncState === 'pending_upload' ||
      e.syncState === 'retry_scheduled' ||
      e.syncState === 'auth_required' ||
      e.syncState === 'syncing'
  );
  const resolvedEntries = entries.filter(
    (e) => e.syncState === 'local_resolved' || e.syncState === 'synced' || e.syncState === 'error'
  );

  const row = (entry: LocalScanEntry) => {
    const answer = getAnswer(entry, topics);
    const ocrOpen =
      entry.ocr &&
      ['pending_upload', 'uploading', 'retry_scheduled', 'auth_required'].includes(entry.ocr.state);
    return (
      <li key={entry.id}>
        <button type="button" className="history-row" onClick={() => onSelectEntry(entry)}>
          <AnswerMark kind={answer.kind} size={44} />
          <span>
            <strong>{entry.productName ?? `Produkt ${entry.gtin}`}</strong>
            <span className="history-answer">
              {answer.word}
              {answer.reasons[0] ? ` · ${answer.reasons[0].text}` : ''}
            </span>
            {!entry.evaluation && entry.lastError && (
              <span className="muted">{formatScanErrorDe(entry.lastError)}</span>
            )}
            {entry.ocr?.state === 'proposal_ready' && (
              <span className="muted">Angaben vom Foto prüfen</span>
            )}
            {ocrOpen && (
              <span className="muted">
                Etikettenfoto: {entry.ocr?.message ?? 'wird nachgeholt'}
              </span>
            )}
          </span>
          <time dateTime={entry.scannedAt}>
            {new Date(entry.scannedAt).toLocaleString('de-DE', {
              day: '2-digit',
              month: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
            })}
          </time>
        </button>
      </li>
    );
  };

  return (
    <div className="page">
      <div className="row-between">
        <h1>Verlauf</h1>
        <button
          type="button"
          className="btn"
          disabled={!isOnline || isSyncing}
          onClick={() => void onSyncNow()}
        >
          <RefreshCw size={18} aria-hidden="true" />
          {isSyncing ? 'Gleiche ab …' : 'Jetzt abgleichen'}
        </button>
      </div>

      {entries.length === 0 && (
        <p role="status">
          Noch nichts gescannt. Jedes geprüfte Produkt erscheint hier, auch wenn du ohne Netz
          scannst.
        </p>
      )}

      {openEntries.length > 0 && (
        <section aria-label="Offene Scan-Aufträge">
          <h2>Noch offen</h2>
          <ul className="history">{openEntries.map(row)}</ul>
        </section>
      )}

      {resolvedEntries.length > 0 && (
        <section aria-label="Abgeschlossene Scans">
          <h2>Geprüft</h2>
          <ul className="history">{resolvedEntries.map(row)}</ul>
        </section>
      )}
    </div>
  );
}
