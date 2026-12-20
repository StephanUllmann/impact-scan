import { useMemo, useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import {
  computeSnapshotCategoryCoverage,
  type AiUsageSummary,
  type CategoryCoverageStatus,
  type CoverageOptions,
  type PendingReviewItem,
  type SnapshotPayload,
  type StatementReviewRequest,
} from '@impact-scan/shared';

interface DataSyncViewProps {
  coverageOptions?: CoverageOptions;
  snapshot: SnapshotPayload | null;
  lastSyncAt: string | null;
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  lastError: string | null;
  aiUsage?: AiUsageSummary | null;
  pendingReviews?: PendingReviewItem[];
  onSyncNow: () => Promise<void>;
  onReviewStatement?: (req: StatementReviewRequest) => Promise<void>;
  onClearDevice: () => Promise<void>;
}

function formatMicroUsd(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  return `$${usd.toFixed(4)}`;
}

function formatCoverageStatusDe(status: CategoryCoverageStatus): string {
  switch (status) {
    case 'covered':
      return 'Abgedeckt';
    case 'partial':
      return 'Teilweise';
    case 'expired':
      return 'Abgelaufen';
    case 'uncovered':
      return 'Offen';
  }
}

function formatImportOutcomeDe(outcome: 'success' | 'partial' | 'failed'): string {
  switch (outcome) {
    case 'success':
      return 'Erfolgreich';
    case 'partial':
      return 'Teilweise';
    case 'failed':
      return 'Fehlgeschlagen';
  }
}

export function DataSyncView({
  coverageOptions,
  snapshot,
  lastSyncAt,
  isOnline,
  isSyncing,
  pendingCount,
  lastError,
  aiUsage = null,
  pendingReviews = [],
  onSyncNow,
  onReviewStatement,
  onClearDevice,
}: DataSyncViewProps) {
  const [confirmClear, setConfirmClear] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [sourceInput, setSourceInput] = useState<Record<string, string>>({});

  const categoryCoverage = useMemo(() => snapshot
    ? computeSnapshotCategoryCoverage(snapshot.data, new Date().toISOString(), coverageOptions)
    : [], [snapshot, coverageOptions, lastSyncAt]);
  const importRuns = snapshot?.data.importRuns ?? [];

  async function handleReviewAction(
    item: PendingReviewItem,
    action: 'confirm' | 'dispute' | 'revoke'
  ) {
    if (!onReviewStatement) return;
    setReviewingId(item.statementId);
    try {
      const citation = sourceInput[item.statementId]?.trim();
      await onReviewStatement({
        statementType: item.statementType,
        statementId: item.statementId,
        action,
        ...(action === 'confirm' && citation
          ? {
              evidence: {
                sourceName: 'Manuelle Primärbeleg-Prüfung',
                citationLocator: citation,
              },
            }
          : {}),
        ...(action === 'dispute' && citation ? { reason: citation } : {}),
      });
    } finally {
      setReviewingId(null);
    }
  }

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

      {snapshot && (
        <section className="card" aria-label="Quellenabdeckung je Kategorie">
          <h2 className="card-title">Quellenabdeckung je Kategorie</h2>
          <p className="muted" style={{ marginTop: 0 }}>
            Zeigt für alle gespeicherten Akteure, welche Prüfbereiche aktuell belegt sind und wo
            noch Lücken bestehen.
          </p>
          <ul className="detail-list">
            {categoryCoverage.map((cat) => (
              <li key={cat.category}>
                <div className="row-between">
                  <strong>{cat.label}</strong>
                  <span
                    className={`pill ${cat.status === 'covered' ? 'pill--online' : 'pill--offline'}`}
                  >
                    {formatCoverageStatusDe(cat.status)}
                  </span>
                </div>
                <div className="muted">
                  {cat.checkedActors} / {cat.totalActors} Akteure geprüft
                  {cat.latestCheckedAt ? ` · Stand ${cat.latestCheckedAt.slice(0, 10)}` : ''}
                  {cat.findingsCount > 0 ? ` · ${cat.findingsCount} Befund(e)` : ''}
                  {cat.infoCount > 0 ? ` · ${cat.infoCount} Hinweis(e)` : ''}
                </div>
                {cat.sourceVersions.length > 0 && (
                  <div className="muted" style={{ fontSize: '0.75rem' }}>
                    Quellenstand: {cat.sourceVersions.join(', ')}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {importRuns.length > 0 && (
        <section className="card" aria-label="Letzte Importläufe und Quellenstände">
          <h2 className="card-title">Quellen-Importläufe ({importRuns.length})</h2>
          <ul className="detail-list">
            {importRuns.slice(0, 10).map((run) => (
              <li key={run.id}>
                <div className="row-between">
                  <strong>{run.sourceName}</strong>
                  <span
                    className={`pill ${run.outcome === 'success' ? 'pill--online' : 'pill--offline'}`}
                  >
                    {formatImportOutcomeDe(run.outcome)}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: '0.8125rem' }}>
                  Version: <span className="mono">{run.importVersion}</span> · Abruf{' '}
                  {run.fetchedAt.slice(0, 10)}
                  {run.checkedPeriod ? ` · Zeitraum: ${run.checkedPeriod}` : ''}
                </div>
                {run.notes && (
                  <div className="muted" style={{ fontSize: '0.8125rem' }}>
                    {run.notes}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {pendingReviews.length > 0 && onReviewStatement && (
        <section className="card" aria-label="Offene Kandidaten und Konflikte prüfen">
          <h2 className="card-title">
            Offene Kandidaten & Konflikte ({pendingReviews.length})
          </h2>
          <p className="muted" style={{ marginTop: 0 }}>
            Wikidata-/Katalog-Kandidaten und strittige Aussagen werden erst nach Prüfung mit
            Primärbeleg in die automatische Bewertung übernommen.
          </p>
          <ul className="detail-list">
            {pendingReviews.map((item) => (
              <li key={`${item.statementType}-${item.statementId}`} className="stack">
                <div className="row-between">
                  <strong>{item.summary}</strong>
                  <span className="pill pill--offline">
                    {item.status === 'disputed' ? 'Strittig' : 'Kandidat'}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: '0.8125rem' }}>
                  {item.roleOrCategory} · Belege: {item.evidenceCount} · Widersprüche:{' '}
                  {item.disputeCount}
                </div>
                <input
                  type="text"
                  className="text-input"
                  aria-label={`Primärbeleg oder Grund für ${item.summary}`}
                  placeholder="Primärbeleg (z. B. HRB-Eintrag / Aktenzeichen) oder Konfliktgrund"
                  value={sourceInput[item.statementId] ?? ''}
                  onChange={(e) =>
                    setSourceInput((prev) => ({ ...prev, [item.statementId]: e.target.value }))
                  }
                />
                <div className="input-row">
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={!isOnline || reviewingId === item.statementId}
                    onClick={() => void handleReviewAction(item, 'confirm')}
                  >
                    Mit Beleg bestätigen
                  </button>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={!isOnline || reviewingId === item.statementId}
                    onClick={() => void handleReviewAction(item, 'dispute')}
                  >
                    Strittig
                  </button>
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    disabled={!isOnline || reviewingId === item.statementId}
                    onClick={() => void handleReviewAction(item, 'revoke')}
                  >
                    Widerrufen
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {aiUsage && (
        <section className="card" aria-label="KI-Kontingente und Verbrauch">
          <h2 className="card-title">KI-Nutzung & Tageskontingente</h2>
          {!aiUsage.configured ? (
            <p className="muted" style={{ margin: 0 }}>
              Vertex AI ist auf dem Server nicht konfiguriert. Barcode-Scan, manuelle
              Kennzeicheneingabe und strukturierte Importe funktionieren vollständig ohne KI.
            </p>
          ) : (
            <ul className="detail-list">
              <li>
                <strong>Modell / Region:</strong>{' '}
                <span className="mono">
                  {aiUsage.model} ({aiUsage.location})
                </span>
              </li>
              {aiUsage.features.map((feat) => (
                <li key={feat.feature}>
                  <strong>
                    {feat.feature === 'ocr' ? 'Etiketten-OCR' : 'Dokumentextraktion'} heute (
                    {aiUsage.today}):
                  </strong>{' '}
                  {feat.reservedCount} / {feat.dailyLimit} Versuche ({feat.completedCount}{' '}
                  erfolgreich, {feat.failedCount} Fehler)
                  <div className="muted" style={{ marginTop: '0.25rem' }}>
                    Tokens: {feat.promptTokens + feat.outputTokens + feat.thoughtsTokens} gesamt
                    (davon {feat.thoughtsTokens} Reasoning) · geschätzt{' '}
                    {formatMicroUsd(feat.estimatedCostMicroUsd)}
                    {feat.feature === 'ocr' &&
                    feat.successfulAssignments > 0 &&
                    feat.costPerAssignmentMicroUsd !== null
                      ? ` · ${feat.successfulAssignments} bestätigte Zuordnungen (${formatMicroUsd(feat.costPerAssignmentMicroUsd)}/Zuordnung)`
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
