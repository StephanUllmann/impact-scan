import { RefreshCw } from 'lucide-react';
import type { LocalScanEntry } from '../storage/db.js';
import { getEvaluationDisplay, getSyncDisplay, StatusBadge } from './StatusBadge.js';

interface HistoryViewProps {
  entries: LocalScanEntry[];
  isOnline: boolean;
  isSyncing: boolean;
  onSyncNow: () => Promise<void>;
  onSelectEntry: (entry: LocalScanEntry) => void;
}

function formatScanErrorDe(errorCode: string): string {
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

  return (
    <div className="stack">
      <div className="row-between">
        <h2 className="card-title" style={{ margin: 0 }}>
          Verlauf ({entries.length})
        </h2>
        <button
          type="button"
          className="btn btn--sm"
          disabled={!isOnline || isSyncing}
          onClick={() => void onSyncNow()}
        >
          <RefreshCw size={15} aria-hidden="true" />
          {isSyncing ? 'Gleiche ab …' : 'Jetzt abgleichen'}
        </button>
      </div>

      {entries.length === 0 && (
        <div className="card" role="status">
          <p style={{ margin: 0, fontWeight: 600 }}>Noch keine Scans gespeichert.</p>
          <p className="muted" style={{ margin: '0.25rem 0 0 0' }}>
            Scanne ein Produkt oder nutze die manuelle GTIN-Eingabe – alle Ergebnisse und offenen
            Aufträge erscheinen hier.
          </p>
        </div>
      )}

      {openEntries.length > 0 && (
        <section className="stack" aria-label="Offene Scan-Aufträge">
          <h3 className="section-heading">Offene Aufträge ({openEntries.length})</h3>
          {openEntries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={`card result-card result-card--${getSyncDisplay(entry.syncState).cssVariant}`}
              style={{ textAlign: 'left', width: '100%' }}
              onClick={() => onSelectEntry(entry)}
            >
              <div className="row-between" style={{ marginBottom: '0.25rem' }}>
                <StatusBadge evaluationStatus={null} syncState={entry.syncState} />
                <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                  {entry.gtin}
                </span>
              </div>
              <strong>{entry.productName ?? `Produkt ${entry.gtin}`}</strong>
              <p className="muted" style={{ margin: '0.25rem 0 0 0' }}>
                {entry.lastError
                  ? formatScanErrorDe(entry.lastError)
                  : 'Für später gespeichert – automatische Fortsetzung bei Verbindung.'}
              </p>
            </button>
          ))}
        </section>
      )}

      {resolvedEntries.length > 0 && (
        <section className="stack" aria-label="Abgeschlossene Scans">
          <h3 className="section-heading">Geprüfte Produkte ({resolvedEntries.length})</h3>
          {resolvedEntries.map((entry) => {
            const variant = entry.evaluation
              ? getEvaluationDisplay(entry.evaluation.effectiveStatus).cssVariant
              : 'unknown';
            return (
              <button
                key={entry.id}
                type="button"
                className={`card result-card result-card--${variant}`}
                style={{ textAlign: 'left', width: '100%' }}
                onClick={() => onSelectEntry(entry)}
              >
                <div className="row-between" style={{ marginBottom: '0.25rem' }}>
                  <StatusBadge
                    evaluationStatus={entry.evaluation?.effectiveStatus ?? 'unknown'}
                    isPersonalOverride={entry.evaluation?.isPersonalOverride}
                  />
                  <span className="muted" style={{ fontSize: '0.75rem' }}>
                    {entry.scannedAt.slice(0, 16).replace('T', ' ')}
                  </span>
                </div>
                <strong>{entry.productName ?? `Produkt ${entry.gtin}`}</strong>
                <p className="muted" style={{ margin: '0.25rem 0 0 0' }}>
                  {entry.evaluation?.primaryReason ?? 'Keine Einschätzung verfügbar.'}
                </p>
                {entry.ocr?.state === 'proposal_ready' && (
                  <p className="ocr-inline-note" style={{ margin: '0.25rem 0 0 0' }}>
                    OCR-Vorschlag prüfen: {entry.ocr.analysis?.summaryMessage ?? 'Bereit'}
                  </p>
                )}
                {entry.ocr &&
                  (entry.ocr.state === 'pending_upload' ||
                    entry.ocr.state === 'uploading' ||
                    entry.ocr.state === 'retry_scheduled' ||
                    entry.ocr.state === 'auth_required') && (
                    <p className="muted" style={{ margin: '0.25rem 0 0 0', fontSize: '0.75rem' }}>
                      Etikettenfoto offen: {entry.ocr.message ?? 'Wird nachgeholt.'}
                    </p>
                  )}
              </button>
            );
          })}
        </section>
      )}
    </div>
  );
}
