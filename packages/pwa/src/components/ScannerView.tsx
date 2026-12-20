import { useEffect, useRef, useState } from 'react';
import { CameraOff, Keyboard, RefreshCw, X } from 'lucide-react';
import { formatCriterionDe, validateGtin, type Topic } from '@impact-scan/shared';
import { createBarcodeDecoder, ScannerDeduplicator } from '../services/barcodeScanner.js';
import type { LocalScanEntry } from '../storage/db.js';
import { getAnswer, pendingAnswer } from './answer.js';
import { AnswerMark, TopicTile } from './Pictogram.js';
import { ReasonList } from './ReasonList.js';

interface ScannerViewProps {
  latestScan: LocalScanEntry | null;
  /** GTIN whose lookup is still running; hides the previous product's answer. */
  checkingGtin?: string | null;
  /** Release camera hardware while an overlay (e.g. DetailSheet / label photo) is open. */
  paused?: boolean;
  topics: Topic[];
  activeCriteria: string[];
  onScanGtin: (gtin: string) => Promise<void>;
  onOpenDetail: (entry: LocalScanEntry) => void;
}

function getErrorName(err: unknown): string {
  if (err instanceof Error) return err.name;
  if (err && typeof err === 'object' && 'name' in err && typeof err.name === 'string') {
    return err.name;
  }
  return '';
}

async function acquireCameraStream(): Promise<MediaStream> {
  const attempts: MediaStreamConstraints[] = [
    {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    },
    {
      video: { facingMode: 'environment' },
      audio: false,
    },
    {
      video: true,
      audio: false,
    },
  ];

  let lastError: unknown;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
      const name = getErrorName(err);
      if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
        continue;
      }
      throw err;
    }
  }
  throw lastError;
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
  { gtin: '2000000000206', label: 'T1 Eigentümer + Petro' },
  { gtin: '2000000000213', label: 'T2 Russland' },
];

export function ScannerView({
  latestScan,
  checkingGtin = null,
  paused = false,
  topics,
  activeCriteria,
  onScanGtin,
  onOpenDetail,
}: ScannerViewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const restartCameraRef = useRef<(() => void) | null>(null);
  const dedupRef = useRef(new ScannerDeduplicator(3500));

  const [cameraState, setCameraState] = useState<'idle' | 'active' | 'denied' | 'unavailable'>(
    'idle'
  );
  const [cameraMessage, setCameraMessage] = useState<string | null>(null);
  const [manualInput, setManualInput] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);

  const onScanRef = useRef(onScanGtin);
  useEffect(() => {
    onScanRef.current = onScanGtin;
  }, [onScanGtin]);

  useEffect(() => {
    if (showManual) {
      manualInputRef.current?.focus();
    }
  }, [showManual]);

  useEffect(() => {
    if (paused) return;

    let disposed = false;
    let generation = 0;
    let activeStream: MediaStream | null = null;
    let scanTimerId: number | null = null;
    let retryTimerId: number | null = null;
    let trackCleanup: Array<() => void> = [];

    function stopCamera() {
      generation += 1;
      if (scanTimerId !== null) {
        window.clearTimeout(scanTimerId);
        scanTimerId = null;
      }
      if (retryTimerId !== null) {
        window.clearTimeout(retryTimerId);
        retryTimerId = null;
      }
      for (const off of trackCleanup) off();
      trackCleanup = [];

      if (activeStream) {
        for (const track of activeStream.getTracks()) {
          track.stop();
        }
        activeStream = null;
      }

      const video = videoRef.current;
      if (video && video.srcObject) {
        try {
          video.pause();
        } catch {
          // Ignore pause errors if the media element is not ready
        }
        video.srcObject = null;
      }
    }

    const isPageHidden = () => document.visibilityState === 'hidden';

    async function startCamera(busyRetriesLeft = 1) {
      if (disposed || isPageHidden()) return;

      stopCamera();
      const myGen = generation;
      setCameraState('idle');
      setCameraMessage(null);

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        setCameraState('unavailable');
        setCameraMessage('Keine Kamera verfügbar. Gib die Nummer unter dem Barcode ein.');
        return;
      }

      let acquiredStream: MediaStream | null = null;
      try {
        acquiredStream = await acquireCameraStream();

        if (disposed || generation !== myGen || isPageHidden()) {
          for (const track of acquiredStream.getTracks()) track.stop();
          return;
        }

        const video = videoRef.current;
        if (!video) {
          for (const track of acquiredStream.getTracks()) track.stop();
          return;
        }

        activeStream = acquiredStream;
        acquiredStream = null;

        for (const track of activeStream.getVideoTracks()) {
          const onTrackEnded = () => {
            if (disposed || generation !== myGen) return;
            stopCamera();
            if (!isPageHidden()) {
              setCameraState('unavailable');
              setCameraMessage(
                'Die Kamera-Verbindung wurde unterbrochen. Tippe auf „Kamera erneut starten“ oder gib die Nummer ein.'
              );
            }
          };
          track.addEventListener('ended', onTrackEnded);
          trackCleanup.push(() => track.removeEventListener('ended', onTrackEnded));
        }

        video.srcObject = activeStream;
        await video.play();

        if (disposed || generation !== myGen || isPageHidden()) {
          stopCamera();
          return;
        }

        const decoder = await createBarcodeDecoder();
        if (disposed || generation !== myGen || isPageHidden()) {
          stopCamera();
          return;
        }

        setCameraState('active');
        setCameraMessage(null);

        const tick = async () => {
          if (disposed || generation !== myGen) return;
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
          if (!disposed && generation === myGen) {
            scanTimerId = window.setTimeout(tick, 220);
          }
        };

        scanTimerId = window.setTimeout(tick, 250);
      } catch (err) {
        if (acquiredStream) {
          for (const track of acquiredStream.getTracks()) track.stop();
        }
        if (disposed || generation !== myGen) return;
        stopCamera();

        const errName = getErrorName(err);
        if (errName === 'NotReadableError' && busyRetriesLeft > 0) {
          const retryGen = generation;
          retryTimerId = window.setTimeout(() => {
            if (!disposed && generation === retryGen && document.visibilityState === 'visible') {
              void startCamera(busyRetriesLeft - 1);
            }
          }, 450);
          return;
        }

        const isDenied = errName === 'NotAllowedError' || errName === 'PermissionDeniedError';
        const isBusy = errName === 'NotReadableError' || errName === 'AbortError';
        setCameraState(isDenied ? 'denied' : 'unavailable');
        setCameraMessage(
          isDenied
            ? 'Die Kamera ist gesperrt. Erlaube den Zugriff im Browser oder gib die Nummer unter dem Barcode ein.'
            : isBusy
              ? 'Die Kamera wird gerade von einem anderen Tab oder einer anderen App genutzt.'
              : 'Die Kamera startet nicht. Gib die Nummer unter dem Barcode ein.'
        );
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopCamera();
      } else if (document.visibilityState === 'visible') {
        void startCamera();
      }
    };

    const handlePageHide = () => {
      stopCamera();
    };

    const handlePageShow = () => {
      if (document.visibilityState === 'visible' && !activeStream) {
        void startCamera();
      }
    };

    restartCameraRef.current = () => {
      void startCamera();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    void startCamera();

    return () => {
      disposed = true;
      restartCameraRef.current = null;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      stopCamera();
    };
  }, [paused]);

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
    setShowManual(false);
  }

  const noCamera = cameraState === 'denied' || cameraState === 'unavailable';
  const manualOpen = showManual || noCamera;
  const answer = checkingGtin ? pendingAnswer() : latestScan && getAnswer(latestScan, topics);
  const scan = checkingGtin ? null : latestScan;
  const ocr = scan?.ocr;

  return (
    <div className="scan">
      <section className="camera" aria-label="Barcode-Scanner">
        <video
          ref={videoRef}
          className={
            cameraState === 'active' ? 'camera-video' : 'camera-video camera-video--hidden'
          }
          autoPlay
          playsInline
          muted
          aria-label="Kamera-Vorschau zum Barcode-Scannen"
          aria-hidden={cameraState !== 'active'}
        />
        <canvas ref={canvasRef} hidden aria-hidden="true" />
        {cameraState === 'active' && <div className="camera-frame" aria-hidden="true" />}
        {cameraState !== 'active' && (
          <div className="camera-message" role="status">
            {noCamera && <CameraOff size={24} aria-hidden="true" />}
            <p>{cameraMessage ?? 'Kamera wird gestartet …'}</p>
            {noCamera && (
              <button
                type="button"
                className="btn btn--sm camera-retry"
                onClick={() => restartCameraRef.current?.()}
              >
                <RefreshCw size={16} aria-hidden="true" />
                Kamera erneut starten
              </button>
            )}
          </div>
        )}

        {manualOpen ? (
          <form
            className="manual"
            onSubmit={handleManualSubmit}
            noValidate
            aria-label="Manuelle Barcode-Eingabe"
          >
            <div className="row-between" style={{ marginBottom: '0.375rem' }}>
              <label htmlFor="manual-gtin-input" style={{ marginBottom: 0 }}>
                Barcode manuell eingeben
              </label>
              {!noCamera && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Manuelle Eingabe schließen"
                  onClick={() => {
                    setShowManual(false);
                    setManualError(null);
                  }}
                >
                  <X size={20} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="input-row">
              <input
                ref={manualInputRef}
                id="manual-gtin-input"
                className="text-input"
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
        ) : (
          <button type="button" className="camera-btn" onClick={() => setShowManual(true)}>
            <Keyboard size={20} aria-hidden="true" />
            Nummer eingeben
          </button>
        )}
        {import.meta.env.DEV && (
          <select
            className="dev-scan"
            aria-label="Testprodukt scannen (nur Entwicklung)"
            value=""
            onChange={(e) => {
              if (e.target.value) void onScanGtin(e.target.value);
            }}
          >
            <option value="">Test</option>
            {TEST_SHORTCUTS.map((item) => (
              <option key={item.gtin} value={item.gtin}>
                {item.label}
              </option>
            ))}
          </select>
        )}
      </section>

      <section
        className="answer-slot"
        aria-live="polite"
        aria-atomic="true"
        aria-label="Letztes Scan-Ergebnis"
      >
        {answer ? (
          <div
            key={`${checkingGtin ?? scan?.id}-${answer.word}`}
            className={`answer answer--${answer.kind}`}
          >
            <div className="answer-head">
              <p className="answer-word">{answer.word}</p>
              <AnswerMark kind={answer.kind} size={64} />
            </div>
            <p className="answer-meaning">{answer.meaning}</p>
            <h2 className="answer-product">
              {scan?.productName ?? `Produkt ${checkingGtin ?? scan?.gtin}`}
            </h2>
            <ReasonList answer={answer} />
            {ocr?.state === 'proposal_ready' && ocr.analysis && (
              <p className="answer-note">{ocr.analysis.summaryMessage}</p>
            )}
            {ocr && ['uploading', 'pending_upload', 'retry_scheduled'].includes(ocr.state) && (
              <p className="answer-note">
                {ocr.message ?? 'Etikettenfoto wird im Hintergrund ausgewertet.'}
              </p>
            )}
            {scan && (
              <button type="button" className="btn answer-more" onClick={() => onOpenDetail(scan)}>
                {ocr?.state === 'proposal_ready'
                  ? 'Vorschlag prüfen'
                  : answer.kind === 'yes'
                    ? 'Warum?'
                    : 'Details'}
              </button>
            )}
          </div>
        ) : (
          <div className="answer answer--idle">
            <h2 className="idle-question">Unterstützt dieser Kauf etwas, das du nicht willst?</h2>
            <p>
              {activeCriteria.length
                ? 'Halte den Barcode vor die Kamera. Geprüft werden deine Themen:'
                : 'Noch ist kein Thema aktiv. Wähle unter „Themen“, worauf geachtet werden soll.'}
            </p>
            <ul className="idle-topics">
              {activeCriteria.map((criterion) => (
                <li key={criterion}>
                  <TopicTile criterion={criterion} />
                  <span className="sr-only">{formatCriterionDe(criterion, topics)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
