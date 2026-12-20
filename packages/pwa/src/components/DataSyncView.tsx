import { useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import type { AiUsageSummary, SnapshotPayload } from '@impact-scan/shared';

interface DataSyncViewProps {
  snapshot: SnapshotPayload | null;
  lastSyncAt: string | null;
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  lastError: string | null;
  aiUsage?: AiUsageSummary | null;
  onSyncNow: () => Promise<void>;
  onClearDevice: () => Promise<void>;
}

function formatMicroUsd(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  return `$${usd.toFixed(4)}`;
}

export function DataSyncView({
  snapshot,
  lastSyncAt,
  isOnline,
  isSyncing,
  pendingCount,
  lastError,
  aiUsage = null,
  onSyncNow,
  onClearDevice,
}: DataSyncViewProps) {
  const [confirmClear, setConfirmClear] = useState(false);

  return (
    <div className="stack">
      <section className="card" aria-label="Offline-Datenstand">
        <div className="row-between" style={{ marginBottom: '0.5rem' }}>
          <h2 className="card-title" style={{ margin: 0 }}>
            Offline-Stand & Abgleich
          </h2>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={!isOnline || isSyncing}
            onClick={() => void onSyncNow()}
          >
            <RefreshCw size={15} aria-hidden="true" />
            {isSyncing ? 'Aktualisiere …' : 'Aktualisieren'}
          </button>
        </div>

        {lastError && (
          <div className="banner banner--error" style={{ marginBottom: '0.75rem' }} role="alert">
            {lastError}
          </div>
        )}

        {snapshot ? (
          <ul className="detail-list">
            <li>
              <strong>Snapshot-Version:</strong>{' '}
              <span className="mono">{snapshot.meta.version}</span>
            </li>
            <li>
              <strong>Regelversion:</strong>{' '}
              <span className="mono">{snapshot.meta.ruleVersion}</span>
            </li>
            <li>
              <strong>Prüfsumme (SHA-256):</strong>{' '}
              <span className="mono">{snapshot.meta.sha256.slice(0, 16)}…</span>
            </li>
            <li>
              <strong>Umfang:</strong> {snapshot.meta.counts.products} Produkte ·{' '}
              {snapshot.meta.counts.actors} Akteure · {snapshot.meta.counts.events} Ereignisse ·{' '}
              {snapshot.meta.counts.evidence} Belege
            </li>
            <li>
              <strong>Letzter Abgleich:</strong>{' '}
              {lastSyncAt ? lastSyncAt.slice(0, 19).replace('T', ' ') : 'unbekannt'}
            </li>
            <li>
              <strong>Offene Aufträge:</strong> {pendingCount}
            </li>
          </ul>
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            Noch kein Offline-Stand auf diesem Gerät gespeichert. Bei aktiver Verbindung auf
            „Aktualisieren“ tippen.
          </p>
        )}
      </section>

      {aiUsage && (
        <section className="card" aria-label="Etiketten-OCR und Kontingent">
          <h2 className="card-title">Etiketten-OCR & Tageskontingent</h2>
          {!aiUsage.configured ? (
            <p className="muted" style={{ margin: 0 }}>
              Vertex AI OCR ist auf dem Server nicht konfiguriert. Barcode-Scan und manuelle
              Kennzeicheneingabe funktionieren vollständig ohne KI.
            </p>
          ) : (
            <ul className="detail-list">
              <li>
                <strong>Modell / Region:</strong>{' '}
                <span className="mono">
                  {aiUsage.model} ({aiUsage.location})
                </span>
              </li>
              {aiUsage.features
                .filter((f) => f.feature === 'ocr')
                .map((ocr) => (
                  <li key={ocr.feature}>
                    <strong>OCR heute ({aiUsage.today}):</strong> {ocr.reservedCount} /{' '}
                    {ocr.dailyLimit} Versuche ({ocr.completedCount} erfolgreich, {ocr.failedCount}{' '}
                    Fehler)
                    <div className="muted" style={{ marginTop: '0.25rem' }}>
                      Tokens: {ocr.promptTokens + ocr.outputTokens + ocr.thoughtsTokens} gesamt (davon{' '}
                      {ocr.thoughtsTokens} Reasoning) · geschätzt {formatMicroUsd(ocr.estimatedCostMicroUsd)}
                      {ocr.successfulAssignments > 0 && ocr.costPerAssignmentMicroUsd !== null
                        ? ` · ${ocr.successfulAssignments} bestätigte Zuordnungen (${formatMicroUsd(ocr.costPerAssignmentMicroUsd)}/Zuordnung)`
                        : ''}
                    </div>
                  </li>
                ))}
            </ul>
          )}
        </section>
      )}

      <section className="card" aria-label="Datenschutz und lokaler Speicher">
        <h2 className="card-title">Lokale Daten & Datenschutz</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Auf diesem Gerät liegen nur der geprüfte Offline-Stand, deine persönlichen Regeln sowie
          ID, Zeit, GTIN und optional eingegebene Kennzeichen deiner Scans. Kein Standort, kein
          Fotoarchiv. Lokale Daten sind gerätegebunden und können beim Löschen der Browserdaten
          verloren gehen.
        </p>

        {!confirmClear ? (
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => setConfirmClear(true)}
          >
            <Trash2 size={16} aria-hidden="true" />
            Gerät leeren
          </button>
        ) : (
          <div className="banner banner--error" role="alertdialog" aria-label="Gerät leeren bestätigen">
            <div>
              <strong>Alle lokalen Daten löschen?</strong>
              <div style={{ marginTop: '0.25rem' }}>
                Entfernt Offline-Stand, Verlauf, offene Aufträge, lokale Regeln und Cache auf diesem
                Gerät unwiderruflich.
              </div>
              <div className="input-row" style={{ marginTop: '0.625rem' }}>
                <button
                  type="button"
                  className="btn btn--danger btn--sm"
                  onClick={() => {
                    setConfirmClear(false);
                    void onClearDevice();
                  }}
                >
                  Endgültig leeren
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => setConfirmClear(false)}
                >
                  Abbrechen
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
