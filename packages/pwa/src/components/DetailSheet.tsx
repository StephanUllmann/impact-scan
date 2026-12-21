import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Camera,
  Check,
  ChevronDown,
  Edit3,
  ExternalLink,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  computeProductCategoryCoverage,
  needsModel,
  formatCriterionDe,
  formatOcrIssueDe,
  formatRoleDe,
  parseHealthMark,
  type ManualProduct,
  type CategoryCoverageStatus,
  type CoverageOptions,
  type EvaluationStatus,
  type EvidenceStatus,
  type PersonalDecision,
  type SnapshotData,
  type Topic,
} from '@impact-scan/shared';
import type { LocalScanEntry } from '../storage/db.js';
import { ProductForm } from './ProductForm.js';
import { LabelPhotoCapture } from './LabelPhotoCapture.js';
import { getAnswer, hitCriterion } from './answer.js';
import { AnswerMark, TopicTile } from './Pictogram.js';

interface DetailSheetProps {
  coverageOptions?: CoverageOptions;
  entry: LocalScanEntry;
  topics: Topic[];
  snapshotData?: SnapshotData | null;
  existingOverride: PersonalDecision | null;
  isOnline?: boolean;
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
  onSaveProduct?: (gtin: string, product: ManualProduct) => Promise<void>;
  onResearchProduct?: (gtin: string, forceRefresh?: boolean) => Promise<string>;
}

const OVERRIDE_OPTIONS: Array<{ value: EvaluationStatus; label: string }> = [
  { value: 'avoid', label: 'Ja, will ich nicht unterstützen' },
  { value: 'clear', label: 'Nein, ist für mich in Ordnung' },
  { value: 'unknown', label: 'Unklar' },
];

const EVIDENCE_STATUS_DE: Record<EvidenceStatus, string> = {
  confirmed: 'belegt',
  candidate: 'unbestätigter Hinweis',
  disputed: 'strittig',
  revoked: 'widerrufen',
};

const COMPANY_SIZE_DE = { small: 'klein', medium: 'mittel', large: 'groß' };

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

function formatDateDe(iso: string): string {
  return new Date(iso).toLocaleDateString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function Fold({
  title,
  hint,
  defaultOpen = false,
  children,
}: {
  title: string;
  hint?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details className="fold" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span>{title}</span>
        {hint && <span className="fold-hint">{hint}</span>}
        <ChevronDown size={20} aria-hidden="true" />
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

export function DetailSheet({
  coverageOptions,
  entry,
  topics,
  snapshotData = null,
  existingOverride,
  isOnline = true,
  onClose,
  onConfirmPackMark,
  onUploadLabelPhoto,
  onDismissOcr,
  onSaveOverride,
  onRemoveOverride,
  onSaveProduct,
  onResearchProduct,
}: DetailSheetProps) {
  const categoryCoverage = useMemo(
    () =>
      snapshotData && entry.evaluation
        ? computeProductCategoryCoverage(
            entry.evaluation,
            snapshotData,
            entry.evaluation.evaluatedAt,
            coverageOptions
          )
        : [],
    [entry.evaluation, snapshotData, coverageOptions]
  );
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const markInputRef = useRef<HTMLInputElement | null>(null);

  const [markInput, setMarkInput] = useState(entry.rawMark ?? '');
  const [markError, setMarkError] = useState<string | null>(null);
  const [submittingMark, setSubmittingMark] = useState(false);
  const [showPhotoCapture, setShowPhotoCapture] = useState(false);
  const [showProductPhoto, setShowProductPhoto] = useState(false);

  const [overrideStatus, setOverrideStatus] = useState<EvaluationStatus>(
    // Older overrides may say 'concern', which now reads as "Ja" too.
    existingOverride?.overrideStatus === 'concern'
      ? 'avoid'
      : (existingOverride?.overrideStatus ?? 'clear')
  );
  const [overrideNote, setOverrideNote] = useState(existingOverride?.note ?? '');
  const [savingDecision, setSavingDecision] = useState(false);
  const [researching, setResearching] = useState(false);
  const [researchStatus, setResearchStatus] = useState<string | null>(null);
  const [syncedEntryMarkKey, setSyncedEntryMarkKey] = useState(
    `${entry.id}:${entry.rawMark ?? ''}`
  );

  const currentEntryMarkKey = `${entry.id}:${entry.rawMark ?? ''}`;
  if (syncedEntryMarkKey !== currentEntryMarkKey) {
    setSyncedEntryMarkKey(currentEntryMarkKey);
    setMarkInput(entry.rawMark ?? '');
  }

  // Read during render: once the page behind turns inert, the browser drops its focus.
  const [opener] = useState(() => document.activeElement);
  useEffect(
    () => () => {
      if (opener instanceof HTMLElement) opener.focus();
    },
    [opener]
  );

  useEffect(() => {
    closeBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const product = snapshotData?.products.find((p) => p.gtin === entry.gtin);
  const linked =
    product &&
    snapshotData?.productActorLinks.some(
      (link) => link.productId === product.id && link.evidenceStatus !== 'revoked'
    );
  const allowEdit =
    !!onSaveProduct && !linked && (!product || product.source === 'manual' || needsModel(product));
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
      setMarkError(
        err instanceof Error ? err.message : 'Kennzeichen konnte nicht gespeichert werden.'
      );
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
      setMarkError(
        err instanceof Error ? err.message : 'Vorschlag konnte nicht übernommen werden.'
      );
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

  async function handleTriggerResearch() {
    if (!onResearchProduct || researching) return;
    setResearching(true);
    setResearchStatus(null);
    try {
      const message = await onResearchProduct(entry.gtin, true);
      setResearchStatus(message);
    } catch (err) {
      setResearchStatus(err instanceof Error ? err.message : 'Recherche fehlgeschlagen.');
    } finally {
      setResearching(false);
    }
  }

  const answer = getAnswer(entry, topics);
  const evidenceById = new Map(entry.evidence.map((item) => [item.id, item]));

  return (
    <div
      className="sheet-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="sheet-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="detail-sheet-title"
      >
        <header className={`sheet-head answer--${answer.kind}`}>
          <AnswerMark kind={answer.kind} size={44} />
          <div className="sheet-title">
            <p className="sheet-word">{answer.word}</p>
            <h2 id="detail-sheet-title">{entry.productName ?? `Produkt ${entry.gtin}`}</h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Detailansicht schließen"
          >
            <X size={24} aria-hidden="true" />
          </button>
        </header>

        <section className="sheet-summary" aria-label="Gründe">
          {product?.brandText && (
            <p>
              {product.productType === 'book' ? 'Verlag' : 'Marke'} · {product.brandText}
            </p>
          )}
          <p>{answer.meaning}</p>
          {product?.source === 'manual' && <p className="muted">Eigene Produktangabe</p>}
          {ev?.isPersonalOverride && ev.personalOverrideNote && ev.hits.length > 0 && (
            <p>Notiz: {ev.personalOverrideNote}</p>
          )}
          {ev && ev.hits.length > 0 ? (
            <ul className="plain-list">
              {ev.hits.map((hit, idx) => {
                const criterion = hitCriterion(hit.ruleId);
                const first = snapshotData?.actorRelationships.find(
                  (r) => r.id === hit.path[0]?.relationshipId
                );
                const root = snapshotData?.actors.find((a) => a.id === first?.sourceActorId);
                const chain = [root?.name, ...hit.path.map((step) => step.actorName)].filter(
                  Boolean
                );
                const proof = snapshotData?.events.find(
                  (event) => event.id === hit.eventId
                )?.supportProof;
                return (
                  <li key={`${hit.ruleId}-${hit.eventId ?? idx}-${hit.actorId}`} className="hit">
                    <TopicTile criterion={criterion} />
                    <div>
                      <strong>{hit.summary}</strong>
                      {criterion && (
                        <div className="muted">{formatCriterionDe(criterion, topics)}</div>
                      )}
                      <div className="muted">
                        {hit.actorName} ({formatRoleDe(hit.path.at(-1)?.role ?? hit.directRole)})
                        {hit.eventDate ? ` · ${formatDateDe(hit.eventDate)}` : ''}
                      </div>
                      {chain.length > 1 && (
                        <div>
                          {formatRoleDe(hit.directRole)} · {chain.join(' → ')}
                        </div>
                      )}
                      {hit.remediationNote && <div>Abhilfe: {hit.remediationNote}</div>}
                      {proof && (
                        <p>
                          Handlung · {evidenceById.get(proof.action)?.sourceName} · Einordnung von{' '}
                          {proof.recipient} · {evidenceById.get(proof.classification)?.sourceName}
                        </p>
                      )}
                      {hit.evidenceIds.map((id) => {
                        const item = evidenceById.get(id);
                        return item?.url ? (
                          <a
                            key={id}
                            className="source-link"
                            href={item.url}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {item.sourceName} <ExternalLink size={14} aria-hidden="true" />
                          </a>
                        ) : null;
                      })}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            answer.reasons.map((reason) => <p key={reason.text}>{reason.text}</p>)
          )}
          {onResearchProduct && (!ev || ev.involvedActors.length === 0) && (
            <div style={{ marginTop: '0.75rem' }}>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={!isOnline || researching}
                onClick={() => void handleTriggerResearch()}
              >
                <RefreshCw size={15} aria-hidden="true" />
                {researching ? 'Recherchiere offene Quellen …' : 'Firma & Themen recherchieren'}
              </button>
              {researchStatus && (
                <p className="muted" role="status" style={{ marginTop: '0.375rem' }}>
                  {researchStatus}
                </p>
              )}
            </div>
          )}
        </section>

        {allowEdit && (
          <Fold title="Produkt ergänzen" defaultOpen={!product || needsModel(product)}>
            <ProductForm
              key={entry.id}
              product={product}
              suggestion={ocr?.analysis}
              online={isOnline}
              save={(value) => onSaveProduct!(entry.gtin, value)}
            />
            <button
              type="button"
              className="btn"
              aria-expanded={showProductPhoto}
              onClick={() => setShowProductPhoto((v) => !v)}
            >
              {showProductPhoto ? 'Foto schließen' : 'Produktfoto auslesen'}
            </button>
            {showProductPhoto && (
              <LabelPhotoCapture
                productPhoto
                onSubmitPhoto={async (blob) => {
                  await onUploadLabelPhoto(entry.id, blob);
                  setShowProductPhoto(false);
                }}
                onCancel={() => setShowProductPhoto(false)}
              />
            )}
            {ocr && (
              <div>
                <p role="status">
                  {ocr.analysis
                    ? 'Bitte die abgelesenen Angaben vor dem Speichern prüfen.'
                    : ocr.message}
                </p>
                <button className="btn" onClick={() => void onDismissOcr(entry.id)}>
                  Foto und Vorschlag verwerfen
                </button>
              </div>
            )}
          </Fold>
        )}
        {(product ? !product.productType || product.productType === 'food' : !allowEdit) && (
          <Fold
            title="Packung genauer bestimmen"
            hint={entry.rawMark ?? (ev?.needsOvalHint ? 'hilft hier weiter' : undefined)}
            defaultOpen={Boolean(ocr) || Boolean(ev?.needsOvalHint)}
          >
            <p className="muted">
              Das ovale Kennzeichen auf tierischen Lebensmitteln nennt den Betrieb, aus dem diese
              Packung kommt.
            </p>
            <button
              type="button"
              className="btn"
              aria-expanded={showPhotoCapture}
              onClick={() => setShowPhotoCapture((v) => !v)}
            >
              <Camera size={18} aria-hidden="true" />
              {showPhotoCapture ? 'Foto schließen' : 'Oval fotografieren'}
            </button>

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
              <div className="banner" style={{ margin: '0.75rem 0' }} role="alert">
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
                      <span key={issue} className="pill">
                        {formatOcrIssueDe(issue)}
                      </span>
                    ))}
                  </div>
                )}

                {ocr.analysis.candidates.length > 0 && (
                  <ul className="plain-list" style={{ marginBottom: '0.5rem' }}>
                    {ocr.analysis.candidates.map((cand) => (
                      <li key={cand.normalizedMark} className="ocr-candidate-row">
                        <div>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '0.375rem',
                              flexWrap: 'wrap',
                            }}
                          >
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
              <label htmlFor="detail-mark-input" className="field-label">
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
                Gilt nur für diese Packung – frühere Beobachtungen anderer Packungen bleiben
                unverändert.
              </p>
            </form>
          </Fold>
        )}

        {ev && ev.involvedActors.length > 0 && (
          <Fold
            title="Firmen und Eigentümer"
            hint={String(new Set(ev.involvedActors.map((a) => a.actorId)).size)}
          >
            <ul className="plain-list">
              {ev.involvedActors.map((a, idx) => (
                <li
                  key={`${a.actorId}-${a.role}-${idx}`}
                  style={{ paddingInlineStart: `${Math.min(a.path.length, 4) * 1.25}rem` }}
                >
                  <strong>{a.actorName}</strong>
                  <div className="muted">
                    {a.kind === 'person' ? 'Person · ' : ''}
                    {formatRoleDe(a.role)}
                    {' · '}
                    {a.isHistoricalOnly
                      ? 'früher, heute nicht mehr'
                      : EVIDENCE_STATUS_DE[a.evidenceStatus]}
                    {a.companySize !== 'unknown'
                      ? ` · Größe: ${COMPANY_SIZE_DE[a.companySize]}`
                      : ''}
                  </div>
                </li>
              ))}
            </ul>
          </Fold>
        )}

        {entry.revisions?.length ? (
          <Fold title="Frühere Bewertungen">
            {entry.revisions.map((revision, index) => (
              <p key={index}>
                Bis {formatDateDe(revision.changedAt)} · {revision.productName} · {revision.reason}
              </p>
            ))}
          </Fold>
        ) : null}
        <Fold title="Belege" hint={String(entry.evidence.length)}>
          {entry.evidence.length === 0 ? (
            <p className="muted">Für diesen Eintrag sind noch keine Belege geladen.</p>
          ) : (
            <ul className="plain-list">
              {entry.evidence.map((item) => (
                <li key={item.id}>
                  <strong>{item.sourceName}</strong>
                  <div>{item.citationLocator}</div>
                  <div className="muted">
                    Abgerufen {formatDateDe(item.retrievedAt)}
                    {item.usageRestriction ? ` · ${item.usageRestriction}` : ''}
                  </div>
                  {item.url && (
                    <a className="source-link" href={item.url} target="_blank" rel="noreferrer">
                      Quelle öffnen <ExternalLink size={14} aria-hidden="true" />
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Fold>

        {ev && ev.infoNotes.length > 0 && (
          <Fold title="Weitere Angaben ohne Wertung" hint={String(ev.infoNotes.length)}>
            <ul className="plain-list">
              {ev.infoNotes.map((note, idx) => (
                <li key={`${note.ruleId}-${note.eventId ?? idx}`}>
                  <strong>{note.actorName}:</strong> {note.summary}
                </li>
              ))}
            </ul>
          </Fold>
        )}

        {ev && (
          <Fold title="Was geprüft wurde und was fehlt">
            <p className="muted">
              Aktive Themen:{' '}
              {ev.checkedScope.length > 0
                ? ev.checkedScope.map((c) => formatCriterionDe(c, topics)).join(', ')
                : 'keine'}
            </p>
            {ev.checkedScope.includes('topic:far_right') && (
              <p className="muted">
                Internationale Organisationen werden anhand einzeln geprüfter Nachweise
                berücksichtigt. Es gibt keine vollständige Länderabdeckung.
              </p>
            )}
            {snapshotData && (
              <ul className="plain-list" aria-label="Quellenabdeckung je Kategorie">
                {categoryCoverage.map((cat) => (
                  <li key={cat.category}>
                    <div className="row-between">
                      <strong>{cat.label}</strong>
                      <span className="pill">{formatCoverageStatusDe(cat.status)}</span>
                    </div>
                    <div className="muted">
                      {cat.totalActors > 0
                        ? `${cat.checkedActors} von ${cat.totalActors} Beteiligten geprüft`
                        : 'Noch keine belegte Firma zugeordnet'}
                      {cat.latestCheckedAt ? ` · Stand ${formatDateDe(cat.latestCheckedAt)}` : ''}
                      {cat.sourceVersions.length > 0
                        ? ` · Quellenstand ${cat.sourceVersions.join(', ')}`
                        : ''}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {ev.gaps.length > 0 ? (
              <>
                <h3 className="section-heading">Offene Lücken</h3>
                <ul className="bullets">
                  {ev.gaps.map((gap) => (
                    <li key={gap}>{gap}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="muted">Keine offenen Lücken in deinen Themen.</p>
            )}
            <p className="muted">
              GTIN {entry.gtin} · Geprüft {formatDateDe(ev.evaluatedAt)} · Regelstand{' '}
              {ev.ruleVersion}
            </p>
            {onResearchProduct && ev.involvedActors.length > 0 && (
              <div style={{ marginTop: '0.75rem' }}>
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={!isOnline || researching}
                  onClick={() => void handleTriggerResearch()}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  {researching ? 'Recherchiere offene Quellen …' : 'Quellen erneut recherchieren'}
                </button>
                {researchStatus && (
                  <p className="muted" role="status" style={{ marginTop: '0.375rem' }}>
                    {researchStatus}
                  </p>
                )}
              </div>
            )}
          </Fold>
        )}

        <Fold
          title="Eigene Einschätzung"
          hint={existingOverride ? 'gesetzt' : undefined}
          defaultOpen={Boolean(existingOverride)}
        >
          <form onSubmit={handleSaveDecision} className="stack">
            <label htmlFor="override-select">Unterstützt das etwas, das ich nicht will?</label>
            <div className="input-row">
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
                  className="btn btn--sm"
                  onClick={() => void onRemoveOverride(existingOverride.id)}
                >
                  Einschätzung aufheben
                </button>
              )}
            </div>
          </form>
        </Fold>
      </div>
    </div>
  );
}
