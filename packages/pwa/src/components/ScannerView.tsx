import { useEffect, useRef, useState } from 'react';
import { Camera, CameraOff, ChevronRight, Keyboard } from 'lucide-react';
import { validateGtin } from '@impact-scan/shared';
import {
  createBarcodeDecoder,
  ScannerDeduplicator,
  type BarcodeEngineKind,
} from '../services/barcodeScanner.js';
import type { LocalScanEntry } from '../storage/db.js';
import { getEvaluationDisplay, getSyncDisplay, StatusBadge } from './StatusBadge.js';

interface ScannerViewProps {
  latestScan: LocalScanEntry | null;
  onScanGtin: (gtin: string) => Promise<void>;
  onOpenDetail: (entry: LocalScanEntry) => void;
}

const TEST_SHORTCUTS: Array<{ gtin: string; label: string }> = [
  { gtin: '3017620422003', label: 'Nutella (Phase 0)' },
  { gtin: '4008452027589', label: 'Weihenstephan H-Milch' },
  { gtin: '4335619081925', label: 'Milbona Milch' },
  { gtin: '2000000000060', label: 'A06 Kleiner Betrieb' },
  { gtin: '2000000000077', label: 'A07 2 Ovale' },
  { gtin: '2000000000084', label: 'A08 Käse (016/018)' },
  { gtin: '2000000000107', label: 'A10 Bedenken' },
  { gtin: '2000000000114', label: 'A11 Konzern' },
  { gtin: '2000000000121', label: 'A12 Unauffällig' },
  { gtin: '2000000000138', label: 'A13 Veraltet' },
];

export function ScannerView({ latestScan, onScanGtin, onOpenDetail }: ScannerViewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const dedupRef = useRef(new ScannerDeduplicator(3500));

  const [cameraState, setCameraState] = useState<'idle' | 'active' | 'denied' | 'unavailable'>('idle');
  const [engineKind, setEngineKind] = useState<BarcodeEngineKind | null>(null);
  const [cameraMessage, setCameraMessage] = useState<string | null>(null);
  const [manualInput, setManualInput] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);
  const [showTestBar, setShowTestBar] = useState(false);

  const onScanRef = useRef(onScanGtin);
  onScanRef.current = onScanGtin;

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;

    async function startCamera() {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        setCameraState('unavailable');
        setCameraMessage('Keine Kamera verfügbar – manuelle Barcode-Eingabe unten nutzen.');
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });

        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();

        const decoder = await createBarcodeDecoder();
        if (cancelled) return;

        setEngineKind(decoder.engine);
        setCameraState('active');
        setCameraMessage(null);

        const tick = async () => {
          if (cancelled) return;
          try {
            if (videoRef.current && canvasRef.current) {
              const gtin = await decoder.decodeFromVideo(videoRef.current, canvasRef.current);
              if (gtin && dedupRef.current.shouldAccept(gtin)) {
                void onScanRef.current(gtin);
              }
            }
          } catch {
            // Keep scanning loop alive across occasional frame errors
          }
          if (!cancelled) {
            timerId = window.setTimeout(tick, 220);
          }
        };

        timerId = window.setTimeout(tick, 250);
      } catch (err) {
        if (cancelled) return;
        const isDenied =
          err instanceof DOMException &&
          (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
        setCameraState(isDenied ? 'denied' : 'unavailable');
        setCameraMessage(
          isDenied
            ? 'Kamera-Zugriff verweigert. Du kannst die GTIN direkt manuell eingeben.'
            : 'Kamera konnte nicht gestartet werden. Manuelle Eingabe bleibt verfügbar.'
        );
      }
    }

    void startCamera();

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  async function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    const check = validateGtin(manualInput);
    if (!check.ok) {
      // A19: Keep user's input intact and show readable error
      setManualError(check.message);
      return;
    }
    setManualError(null);
    await onScanGtin(check.gtin);
    setManualInput('');
  }

  const resultVariant = latestScan?.evaluation
    ? getEvaluationDisplay(latestScan.evaluation.effectiveStatus).cssVariant
    : latestScan
      ? getSyncDisplay(latestScan.syncState).cssVariant
      : 'unknown';

  const resultReason = latestScan?.evaluation
    ? latestScan.evaluation.primaryReason
    : latestScan?.syncState === 'syncing'
      ? 'Wird geprüft – du kannst direkt weiterscannen.'
      : latestScan?.syncState === 'auth_required'
        ? 'Anmeldung abgelaufen – Auftrag bleibt lokal gesichert.'
        : 'Für später gespeichert – wird beim nächsten Abgleich nachgeholt.';

  return (
    <div className="stack">
      <section aria-label="Barcode-Scanner">
        <div className="scanner-box">
          <video
            ref={videoRef}
            className="scanner-video"
            playsInline
            muted
            aria-label="Kamera-Vorschau zum Barcode-Scannen"
            style={{ display: cameraState === 'active' ? 'block' : 'none' }}
          />
          <canvas ref={canvasRef} style={{ display: 'none' }} aria-hidden="true" />
          {cameraState === 'active' ? (
            <div className="scanner-reticle" aria-hidden="true" />
          ) : (
            <div className="scanner-fallback" role="status">
              {cameraState === 'denied' || cameraState === 'unavailable' ? (
                <CameraOff size={28} aria-hidden="true" />
              ) : (
                <Camera size={28} aria-hidden="true" />
              )}
              <p style={{ margin: 0, maxWidth: '32ch', fontSize: '0.9rem' }}>
                {cameraMessage ?? 'Kamera wird gestartet …'}
              </p>
              {(cameraState === 'denied' || cameraState === 'unavailable') && (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => manualInputRef.current?.focus()}
                >
                  <Keyboard size={16} aria-hidden="true" />
                  Manuell eingeben
                </button>
              )}
            </div>
          )}
        </div>
        {engineKind && (
          <p className="muted" style={{ margin: '0.375rem 0 0 0', fontSize: '0.75rem' }}>
            Scanner aktiv ({engineKind === 'native' ? 'Native Erkennung' : 'Lokales WASM'}) · Direkt weiterscannen möglich
          </p>
        )}
      </section>

      {latestScan && (
        <article
          className={`card result-card result-card--${resultVariant}`}
          role="region"
          aria-live="polite"
          aria-label="Letztes Scan-Ergebnis"
          onClick={() => onOpenDetail(latestScan)}
        >
          <div className="row-between" style={{ marginBottom: '0.375rem' }}>
            <StatusBadge
              evaluationStatus={latestScan.evaluation?.effectiveStatus ?? null}
              syncState={latestScan.syncState}
              isPersonalOverride={latestScan.evaluation?.isPersonalOverride}
            />
            <span className="muted mono" style={{ fontSize: '0.75rem' }}>
              {latestScan.gtin}
            </span>
          </div>

          <div className="row-between">
            <div>
              <h2 className="card-title" style={{ marginBottom: '0.25rem' }}>
                {latestScan.productName ?? `Produkt ${latestScan.gtin}`}
              </h2>
              <p style={{ margin: 0, fontSize: '0.9375rem' }}>{resultReason}</p>
              {latestScan.ocr?.state === 'proposal_ready' && latestScan.ocr.analysis && (
                <p className="ocr-inline-note" style={{ margin: '0.375rem 0 0 0' }}>
                  {latestScan.ocr.analysis.summaryMessage}
                </p>
              )}
              {latestScan.ocr &&
                (latestScan.ocr.state === 'uploading' ||
                  latestScan.ocr.state === 'pending_upload' ||
                  latestScan.ocr.state === 'retry_scheduled') && (
                  <p className="muted" style={{ margin: '0.375rem 0 0 0', fontSize: '0.8125rem' }}>
                    {latestScan.ocr.message ?? 'Etikettenfoto wird im Hintergrund ausgewertet.'}
                  </p>
                )}
            </div>
            <button
              type="button"
              className="btn btn--sm"
              aria-label="Details und Quellen öffnen"
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetail(latestScan);
              }}
            >
              <span>
                {latestScan.ocr?.state === 'proposal_ready'
                  ? 'Vorschlag prüfen'
                  : latestScan.evaluation?.needsOvalHint
                    ? 'Oval scannen'
                    : 'Details'}
              </span>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </article>
      )}

      <section className="card" aria-label="Manuelle Barcode-Eingabe">
        <form onSubmit={handleManualSubmit} noValidate>
          <label htmlFor="manual-gtin-input" className="section-heading" style={{ display: 'block' }}>
            Barcode manuell eingeben (GTIN / EAN)
          </label>
          <div className="input-row">
            <input
              ref={manualInputRef}
              id="manual-gtin-input"
              className="text-input mono"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              placeholder="z. B. 4008452027589"
              value={manualInput}
              onChange={(e) => {
                setManualInput(e.target.value);
                if (manualError) setManualError(null);
              }}
              aria-invalid={manualError ? 'true' : 'false'}
              aria-describedby={manualError ? 'manual-gtin-error' : undefined}
            />
            <button type="submit" className="btn btn--primary">
              Prüfen
            </button>
          </div>
          {manualError && (
            <p id="manual-gtin-error" className="field-error" role="alert">
              {manualError}
            </p>
          )}
        </form>

        <div style={{ marginTop: '0.75rem' }}>
          <button
            type="button"
            className="btn btn--sm"
            aria-expanded={showTestBar}
            onClick={() => setShowTestBar((v) => !v)}
          >
            {showTestBar ? 'Testbestand ausblenden' : 'Testbestand & Phase-0-Beispiele testen'}
          </button>
          {showTestBar && (
            <div className="chip-grid" style={{ marginTop: '0.625rem' }}>
              {TEST_SHORTCUTS.map((item) => (
                <button
                  key={item.gtin}
                  type="button"
                  className="chip"
                  onClick={() => {
                    setManualError(null);
                    void onScanGtin(item.gtin);
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
