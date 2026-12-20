import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Check, Edit3, ExternalLink, Trash2, X } from 'lucide-react';
import {
  computeProductCategoryCoverage,
  formatOcrIssueDe,
  formatRoleDe,
  parseHealthMark,
  type CategoryCoverageStatus,
  type CoverageOptions,
  type EvaluationStatus,
  type PersonalDecision,
  type SnapshotData,
} from '@impact-scan/shared';
import type { LocalScanEntry } from '../storage/db.js';
import { LabelPhotoCapture } from './LabelPhotoCapture.js';
import { getEvaluationDisplay, StatusBadge } from './StatusBadge.js';

interface DetailSheetProps {
  coverageOptions?: CoverageOptions;
  entry: LocalScanEntry;
  snapshotData?: SnapshotData | null;
  existingOverride: PersonalDecision | null;
  onClose: () => void;
  onConfirmPackMark: (
    scanId: string,
    rawMark: string,
    readMethod: 'ocr' | 'manual_mark',
    ocrRequestId: string | null
  ) => Promise<void>;
  onUploadLabelPhoto: (scanId: string, imageBlob: Blob) => Promise<void>;
  onDismissOcr: (scanId: string) => Promise<void>;
  onSaveOverride: (gtin: string, status: EvaluationStatus, note: string) => Promise<void>;
  onRemoveOverride: (decisionId: string) => Promise<void>;
}

const OVERRIDE_OPTIONS: Array<{ value: EvaluationStatus; label: string }> = [
  { value: 'avoid', label: 'Meiden' },
  { value: 'concern', label: 'Bedenken' },
  { value: 'unknown', label: 'Unbekannt' },
  { value: 'clear', label: 'Unauffällig' },
];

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

export function DetailSheet({
  coverageOptions,
  entry,
  snapshotData = null,
  existingOverride,
  onClose,
  onConfirmPackMark,
  onUploadLabelPhoto,
  onDismissOcr,
  onSaveOverride,
  onRemoveOverride,
}: DetailSheetProps) {
  const categoryCoverage = useMemo(() => snapshotData && entry.evaluation
    ? computeProductCategoryCoverage(entry.evaluation, snapshotData, entry.evaluation.evaluatedAt, coverageOptions)
    : [], [entry.evaluation, snapshotData, coverageOptions]);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const markInputRef = useRef<HTMLInputElement | null>(null);

  const [markInput, setMarkInput] = useState(entry.rawMark ?? '');
  const [markError, setMarkError] = useState<string | null>(null);
  const [submittingMark, setSubmittingMark] = useState(false);
  const [showPhotoCapture, setShowPhotoCapture] = useState(false);

  const [overrideStatus, setOverrideStatus] = useState<EvaluationStatus>(
    existingOverride?.overrideStatus ?? 'clear'
  );
  const [overrideNote, setOverrideNote] = useState(existingOverride?.note ?? '');
  const [savingDecision, setSavingDecision] = useState(false);

  useEffect(() => {
    setMarkInput(entry.rawMark ?? '');
  }, [entry.id, entry.rawMark]);

  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const ev = entry.evaluation;
  const ocr = entry.ocr ?? null;

  async function handleMarkSubmit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseHealthMark(markInput);
    if (!parsed.ok) {
      setMarkError(parsed.reason);
      return;
    }
    setMarkError(null);
    setSubmittingMark(true);
    try {
      await onConfirmPackMark(entry.id, parsed.mark.raw, 'manual_mark', ocr?.requestId ?? null);
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : 'Kennzeichen konnte nicht gespeichert werden.');
    } finally {
      setSubmittingMark(false);
    }
  }

  async function handleAcceptCandidate(normalizedMark: string) {
    setMarkError(null);
    setSubmittingMark(true);
    try {
      await onConfirmPackMark(entry.id, normalizedMark, 'ocr', ocr?.requestId ?? null);
      setMarkInput(normalizedMark);
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : 'Vorschlag konnte nicht übernommen werden.');
    } finally {
      setSubmittingMark(false);
    }
  }

  function handleEditCandidate(normalizedMark: string) {
    setMarkInput(normalizedMark);
    setMarkError(null);
    markInputRef.current?.focus();
  }

  async function handleSaveDecision(e: React.FormEvent) {
    e.preventDefault();
    setSavingDecision(true);
    try {
      await onSaveOverride(entry.gtin, overrideStatus, overrideNote.trim());
    } finally {
      setSavingDecision(false);
    }
  }

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="detail-sheet-title"
      onClick={onClose}
    >
      <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
        <div className="row-between">
          <div>
            <h2 id="detail-sheet-title" className="card-title" style={{ marginBottom: '0.125rem' }}>
              {entry.productName ?? `Produkt ${entry.gtin}`}
            </h2>
            <p className="muted mono" style={{ margin: 0, fontSize: '0.8125rem' }}>
              GTIN {entry.gtin}
              {entry.rawMark ? ` · Oval: ${entry.rawMark}` : ''}
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="btn btn--sm"
            onClick={onClose}
            aria-label="Detailansicht schließen"
          >
            <X size={18} aria-hidden="true" />
            Schließen
          </button>
        </div>

        {/* Status Summary */}
        <section className="stack" aria-label="Bewertungsübersicht">
          <div className="row-between">
            <StatusBadge
              evaluationStatus={ev?.effectiveStatus ?? null}
              syncState={entry.syncState}
              isPersonalOverride={ev?.isPersonalOverride}
            />
            {ev && (
              <span className="muted" style={{ fontSize: '0.75rem' }}>
                Regelstand {ev.ruleVersion} · geprüft {ev.evaluatedAt.slice(0, 10)}
              </span>
            )}
          </div>

          {ev && <p style={{ margin: 0 }}>{ev.primaryReason}</p>}

          {ev?.isPersonalOverride && (
            <div className="banner banner--warn" role="status">
              <div>
                <strong>Deine Einschätzung aktiv</strong>
                {ev.personalOverrideNote && <div>Notiz: {ev.personalOverrideNote}</div>}
                <div style={{ marginTop: '0.25rem' }}>
                  Automatische Einschätzung bleibt sichtbar:{' '}
                  <strong>{getEvaluationDisplay(ev.automaticStatus).label}</strong> – {ev.primaryReason}
                </div>
              </div>
            </div>
          )}

          {ev?.stalePriorStatus && (
            <div className="banner">
              <div>
                <strong>Frühere Einschätzung:</strong>{' '}
                {getEvaluationDisplay(ev.stalePriorStatus).label}
                {ev.staleLastCheckedAt && ` (Stand ${ev.staleLastCheckedAt.slice(0, 10)})`}
              </div>
            </div>
          )}
        </section>

        {/* Optional Label Photo OCR Proposal & Manual Health Mark Entry */}
        <section className="card" aria-label="Identitätskennzeichen und Etikettenfoto">
          <div className="row-between" style={{ marginBottom: '0.5rem' }}>
            <h3 className="section-heading" style={{ margin: 0 }}>
              Identitätskennzeichen (Oval) dieser Packung
            </h3>
            <button
              type="button"
              className="btn btn--sm"
              aria-expanded={showPhotoCapture}
              onClick={() => setShowPhotoCapture((v) => !v)}
            >
              <Camera size={15} aria-hidden="true" />
              {showPhotoCapture ? 'Foto schließen' : 'Oval fotografieren'}
            </button>
          </div>

          {showPhotoCapture && (
            <LabelPhotoCapture
              onSubmitPhoto={async (blob) => {
                await onUploadLabelPhoto(entry.id, blob);
                setShowPhotoCapture(false);
              }}
              onCancel={() => setShowPhotoCapture(false)}
            />
          )}

          {/* Pending / Deferred / Error OCR status */}
          {ocr &&
            (ocr.state === 'uploading' ||
              ocr.state === 'pending_upload' ||
              ocr.state === 'retry_scheduled' ||
              ocr.state === 'auth_required') && (
              <div className="banner" style={{ margin: '0.75rem 0' }} role="status">
                <div>
                  <strong>
                    {ocr.state === 'uploading'
                      ? 'Etikettenfoto wird ausgewertet …'
                      : 'Etikettenfoto für später gespeichert'}
                  </strong>
                  {ocr.message && <div className="muted">{ocr.message}</div>}
                </div>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void onDismissOcr(entry.id)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  Verwerfen
                </button>
              </div>
            )}

          {ocr && ocr.state === 'error' && (
            <div className="banner banner--error" style={{ margin: '0.75rem 0' }} role="alert">
              <div>
                <strong>OCR nicht verfügbar</strong>
                {ocr.message && <div>{ocr.message}</div>}
              </div>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void onDismissOcr(entry.id)}
              >
                OK
              </button>
            </div>
          )}

          {/* Reviewable OCR Proposal (never auto-assigned!) */}
          {ocr && ocr.state === 'proposal_ready' && ocr.analysis && (
            <div
              className={`ocr-proposal-box ${ocr.analysis.isUncertain ? 'ocr-proposal-box--uncertain' : ''}`}
              role="region"
              aria-label="OCR-Vorschlag prüfen"
            >
              <div className="row-between" style={{ marginBottom: '0.375rem' }}>
                <strong>
                  {ocr.analysis.isUncertain
                    ? 'Unsicherer OCR-Vorschlag – nicht automatisch übernommen'
                    : 'OCR-Vorschlag – bitte kurz prüfen'}
                </strong>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void onDismissOcr(entry.id)}
                >
                  Vorschlag verwerfen
                </button>
              </div>

              <p style={{ margin: '0 0 0.5rem 0', fontSize: '0.875rem' }}>
                {ocr.analysis.summaryMessage}
              </p>

              {ocr.analysis.issues.length > 0 && (
                <div className="chip-grid" style={{ marginBottom: '0.5rem' }}>
                  {ocr.analysis.issues.map((issue) => (
                    <span key={issue} className="pill pill--offline">
                      {formatOcrIssueDe(issue)}
                    </span>
                  ))}
                </div>
              )}

              {ocr.analysis.candidates.length > 0 && (
                <ul className="detail-list" style={{ marginBottom: '0.5rem' }}>
                  {ocr.analysis.candidates.map((cand) => (
                    <li key={cand.normalizedMark} className="ocr-candidate-row">
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', flexWrap: 'wrap' }}>
                          <strong className="mono">{cand.normalizedMark}</strong>
                          {cand.formatKind === 'de_legacy_category' && (
                            <span className="pill">Altformat</span>
                          )}
                          {cand.isAlternative && <span className="pill">Alternative</span>}
                        </div>
                        <div className="muted">
                          {cand.matchedActors.length > 0
                            ? cand.matchedActors
                                .map((a) => (a.seat ? `${a.name} (${a.seat})` : a.name))
                                .join(', ')
                            : 'Kein Registertreffer im Bestand'}
                        </div>
                        {cand.warnings.length > 0 && (
                          <div className="muted" style={{ fontSize: '0.75rem' }}>
                            {cand.warnings.join(' · ')}
                          </div>
                        )}
                      </div>
                      <div className="input-row" style={{ flexShrink: 0 }}>
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={submittingMark}
                          aria-label={`${cand.normalizedMark} übernehmen`}
                          onClick={() => void handleAcceptCandidate(cand.normalizedMark)}
                        >
                          <Check size={14} aria-hidden="true" />
                          Übernehmen
                        </button>
                        <button
                          type="button"
                          className="btn btn--sm"
                          aria-label={`${cand.normalizedMark} bearbeiten`}
                          onClick={() => handleEditCandidate(cand.normalizedMark)}
                        >
                          <Edit3 size={14} aria-hidden="true" />
                          Bearbeiten
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {(ocr.analysis.brandText || ocr.analysis.manufacturerText) && (
                <p className="muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                  Nur vom Etikett abgelesen (nicht automatisch verknüpft):{' '}
                  {[ocr.analysis.brandText, ocr.analysis.manufacturerText]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
            </div>
          )}

          <form onSubmit={handleMarkSubmit} noValidate style={{ marginTop: '0.75rem' }}>
            <label htmlFor="detail-mark-input" className="muted" style={{ display: 'block', marginBottom: '0.25rem' }}>
              Identitätskennzeichen manuell eingeben oder korrigieren (optional)
            </label>
            <div className="input-row">
              <input
                ref={markInputRef}
                id="detail-mark-input"
                type="text"
                className="text-input mono"
                placeholder="z. B. DE BY-901 EG oder DE BY-901 EU"
                value={markInput}
                onChange={(e) => {
                  setMarkInput(e.target.value);
                  if (markError) setMarkError(null);
                }}
              />
              <button type="submit" className="btn btn--primary" disabled={submittingMark}>
                Übernehmen
              </button>
            </div>
            {markError && (
              <p className="field-error" role="alert">
                {markError}
              </p>
            )}
            <p className="muted" style={{ margin: '0.375rem 0 0 0', fontSize: '0.8125rem' }}>
              Gilt nur für diese Packung – frühere Beobachtungen anderer Packungen bleiben unverändert.
            </p>
          </form>
        </section>

        {/* Hits & Notes */}
        {ev && ev.hits.length > 0 && (
          <section aria-label="Treffer">
            <h3 className="section-heading">Auslösende Treffer</h3>
            <ul className="detail-list">
              {ev.hits.map((hit, idx) => (
                <li key={`${hit.ruleId}-${hit.eventId ?? idx}`}>
                  <strong>{hit.summary}</strong>
                  <div className="muted">
                    Akteur: {hit.actorName} ({formatRoleDe(hit.directRole)})
                    {hit.eventDate ? ` · Datum: ${hit.eventDate.slice(0, 10)}` : ''}
                  </div>
                  {hit.path.length > 0 && (
                    <div className="muted">
                      Pfad: {hit.path.map((p) => `${p.actorName} (${formatRoleDe(p.role)})`).join(' → ')}
                    </div>
                  )}
                  {hit.remediationNote && (
                    <div style={{ marginTop: '0.25rem' }}>
                      <strong>Abhilfe dokumentiert:</strong> {hit.remediationNote}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {ev && ev.infoNotes.length > 0 && (
          <section aria-label="Sachliche Hinweise">
            <h3 className="section-heading">Sachliche Hinweise (ohne Warnfarbe)</h3>
            <ul className="detail-list">
              {ev.infoNotes.map((note, idx) => (
                <li key={`${note.ruleId}-${note.eventId ?? idx}`}>
                  <strong>{note.actorName}:</strong> {note.summary}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Involved Actors */}
        {ev && ev.involvedActors.length > 0 && (
          <section aria-label="Beteiligte Akteure">
            <h3 className="section-heading">Beteiligte Akteure & Rollen</h3>
            <ul className="detail-list">
              {ev.involvedActors.map((a, idx) => (
                <li key={`${a.actorId}-${a.role}-${idx}`}>
                  <strong>{a.actorName}</strong> · {formatRoleDe(a.role)}
                  <div className="muted">
                    Status: {a.isHistoricalOnly ? 'historisch (nicht mehr aktiv)' : a.evidenceStatus}
                    {a.companySize !== 'unknown' ? ` · Größe: ${a.companySize}` : ''}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Gaps & Scope */}
        {ev && (
          <section aria-label="Prüfumfang und Lücken">
            <h3 className="section-heading">Prüfumfang & offene Lücken</h3>
            <p className="muted" style={{ margin: '0 0 0.5rem 0' }}>
              Aktive Kriterien:{' '}
              {ev.checkedScope.length > 0 ? ev.checkedScope.join(', ') : 'keine aktiviert'}
              {ev.earliestExpiry ? ` · nächste Prüfung bis ${ev.earliestExpiry.slice(0, 10)}` : ''}
            </p>
            {snapshotData && (
              <div style={{ marginBottom: '0.75rem' }} aria-label="Quellenabdeckung je Kategorie">
                <h4 className="section-heading" style={{ fontSize: '0.8125rem' }}>
                  Quellenabdeckung je Kategorie
                </h4>
                <ul className="detail-list">
                  {categoryCoverage.map((cat) => (
                    <li key={cat.category}>
                      <div className="row-between">
                        <strong>{cat.label}</strong>
                        <span className={`pill ${cat.status === 'covered' ? 'pill--online' : 'pill--offline'}`}>
                          {formatCoverageStatusDe(cat.status)}
                        </span>
                      </div>
                      <div className="muted" style={{ fontSize: '0.8125rem' }}>
                        {cat.totalActors > 0
                          ? `${cat.checkedActors}/${cat.totalActors} Akteure geprüft`
                          : 'Noch kein bestätigter Akteur zugeordnet'}
                        {cat.latestCheckedAt ? ` · Stand ${cat.latestCheckedAt.slice(0, 10)}` : ''}
                        {cat.infoCount > 0 ? ` · ${cat.infoCount} Hinweis(e)` : ''}
                        {cat.findingsCount > 0 ? ` · ${cat.findingsCount} Befund(e)` : ''}
                      </div>
                      {cat.sourceVersions.length > 0 && (
                        <div className="muted" style={{ fontSize: '0.75rem' }}>
                          Quellenstand: {cat.sourceVersions.join(', ')}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {ev.gaps.length > 0 ? (
              <ul className="detail-list">
                {ev.gaps.map((gap, idx) => (
                  <li key={idx}>{gap}</li>
                ))}
              </ul>
            ) : (
              <p className="muted" style={{ margin: 0 }}>
                Keine offenen Lücken im gewählten Prüfumfang.
              </p>
            )}
          </section>
        )}

        {/* Evidence / Quellenansicht */}
        <section aria-label="Belege und Quellen">
          <h3 className="section-heading">Belege & Quellen ({entry.evidence.length})</h3>
          {entry.evidence.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              Noch keine verknüpften Belege für diesen Eintrag geladen.
            </p>
          ) : (
            <ul className="detail-list">
              {entry.evidence.map((item) => (
                <li key={item.id}>
                  <div className="row-between">
                    <strong>{item.sourceName}</strong>
                    <span className="muted" style={{ fontSize: '0.75rem' }}>
                      Abruf {item.retrievedAt.slice(0, 10)}
                    </span>
                  </div>
                  <div>{item.citationLocator}</div>
                  {item.usageRestriction && (
                    <div className="muted" style={{ marginTop: '0.25rem' }}>
                      Lizenz / Hinweis: {item.usageRestriction}
                    </div>
                  )}
                  {item.url && (
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.25rem',
                        marginTop: '0.25rem',
                        fontSize: '0.8125rem',
                      }}
                    >
                      Quelle öffnen <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Personal Decision ("Deine Einschätzung", A17) */}
        <section className="card" aria-label="Eigene Einschätzung">
          <form onSubmit={handleSaveDecision} className="stack">
            <h3 className="section-heading" style={{ marginBottom: 0 }}>
              Deine Einschätzung & Notiz
            </h3>
            <div className="input-row">
              <label htmlFor="override-select" className="muted" style={{ alignSelf: 'center' }}>
                Status:
              </label>
              <select
                id="override-select"
                className="text-input"
                value={overrideStatus}
                onChange={(e) => setOverrideStatus(e.target.value as EvaluationStatus)}
              >
                {OVERRIDE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <input
              type="text"
              className="text-input"
              aria-label="Persönliche Notiz"
              placeholder="Eigene Notiz (bleibt bei Daten-Updates erhalten)"
              value={overrideNote}
              onChange={(e) => setOverrideNote(e.target.value)}
            />
            <div className="row-between">
              <button type="submit" className="btn btn--primary btn--sm" disabled={savingDecision}>
                Einschätzung speichern
              </button>
              {existingOverride && (
                <button
                  type="button"
                  className="btn btn--danger btn--sm"
                  onClick={() => void onRemoveOverride(existingOverride.id)}
                >
                  Aufheben (Automatik wiederherstellen)
                </button>
              )}
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
