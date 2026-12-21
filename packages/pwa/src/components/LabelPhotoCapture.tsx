import { useEffect, useId, useRef, useState } from 'react';
import { Camera, Crop, Sparkles, Trash2 } from 'lucide-react';
import {
  cropAndCompressImage,
  DEFAULT_OVAL_CROP,
  loadImageFile,
  type CropBox,
  type CroppedImageResult,
} from '../services/imageCrop.js';

interface LabelPhotoCaptureProps {
  productPhoto?: boolean;
  disabled?: boolean;
  onSubmitPhoto: (blob: Blob) => Promise<void>;
  onCancel?: () => void;
}

export function LabelPhotoCapture({
  productPhoto = false,
  disabled = false,
  onSubmitPhoto,
  onCancel,
}: LabelPhotoCaptureProps) {
  const initialCrop = productPhoto ? { x: 0, y: 0, width: 1, height: 1 } : DEFAULT_OVAL_CROP;
  const inputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const loadedImageRef = useRef<HTMLImageElement | null>(null);

  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [cropBox, setCropBox] = useState<CropBox>(initialCrop);
  const [cropped, setCropped] = useState<CroppedImageResult | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  useEffect(
    () => () => {
      if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    },
    [sourceUrl]
  );

  useEffect(() => {
    const img = loadedImageRef.current;
    if (!sourceUrl || !img) return;
    let cancelled = false;
    let url: string | undefined;
    const timer = window.setTimeout(async () => {
      try {
        const result = await cropAndCompressImage(img, cropBox);
        if (cancelled) return;
        url = URL.createObjectURL(result.blob);
        setPreviewUrl(url);
        setCropped(result);
        setError(null);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Ausschnitt konnte nicht erstellt werden.');
        }
      }
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [sourceUrl, cropBox]);

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setWorking(true);
    setError(null);
    try {
      const img = await loadImageFile(file);
      loadedImageRef.current = img;
      setSourceUrl(URL.createObjectURL(file));
      setCropBox(initialCrop);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Foto konnte nicht geladen werden.');
    } finally {
      setWorking(false);
    }
  }

  function updateCrop(patch: Partial<CropBox>) {
    setCropped(null);
    setPreviewUrl(null);
    setCropBox((prev) => {
      const width = Math.min(Math.max(patch.width ?? prev.width, 0.2), 1);
      const height = Math.min(Math.max(patch.height ?? prev.height, 0.15), 1);
      const x = Math.min(Math.max(patch.x ?? prev.x, 0), 1 - width);
      const y = Math.min(Math.max(patch.y ?? prev.y, 0), 1 - height);
      return { x, y, width, height };
    });
  }

  function handleDiscard() {
    loadedImageRef.current = null;
    if (fileInputRef.current) fileInputRef.current.value = '';
    setSourceUrl(null);
    setPreviewUrl(null);
    setCropped(null);
    setError(null);
    onCancel?.();
  }

  async function handleSendOcr() {
    if (!cropped) return;
    setWorking(true);
    setError(null);
    try {
      await onSubmitPhoto(cropped.blob);
      handleDiscard();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Foto konnte nicht übermittelt werden.');
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="stack" style={{ marginTop: '0.75rem' }}>
      <input
        ref={fileInputRef}
        id={inputId}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        disabled={disabled || working}
        onChange={(e) => void handleFileChange(e)}
      />

      {!sourceUrl ? (
        <div className="stack">
          <div className="row-between">
            <label htmlFor={inputId} className="btn btn--sm">
              <Camera size={16} aria-hidden="true" />
              {productPhoto
                ? 'Produkt fotografieren / auswählen'
                : 'Etikett fotografieren / auswählen'}
            </label>
            {onCancel && (
              <button type="button" className="btn btn--sm" onClick={handleDiscard}>
                Abbrechen
              </button>
            )}
          </div>
          <p className="muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Nur der zugeschnittene Ausschnitt wird ohne Standortdaten komprimiert und nach der
            Auswertung oder beim Verwerfen sofort gelöscht.
          </p>
        </div>
      ) : (
        <div className="stack">
          <div className="crop-stage" aria-label="Bildausschnitt wählen">
            <img src={sourceUrl} alt="Aufgenommenes Produkt" className="crop-source-img" />
            <div
              className="crop-frame"
              aria-hidden="true"
              style={{
                left: `${cropBox.x * 100}%`,
                top: `${cropBox.y * 100}%`,
                width: `${cropBox.width * 100}%`,
                height: `${cropBox.height * 100}%`,
              }}
            />
          </div>

          <div className="crop-controls">
            <label className="crop-slider">
              <span>Links / Rechts</span>
              <input
                type="range"
                disabled={working || disabled}
                min={0}
                max={Math.max(0, Math.round((1 - cropBox.width) * 100))}
                value={Math.round(cropBox.x * 100)}
                onChange={(e) => updateCrop({ x: Number(e.target.value) / 100 })}
              />
            </label>
            <label className="crop-slider">
              <span>Oben / Unten</span>
              <input
                type="range"
                disabled={working || disabled}
                min={0}
                max={Math.max(0, Math.round((1 - cropBox.height) * 100))}
                value={Math.round(cropBox.y * 100)}
                onChange={(e) => updateCrop({ y: Number(e.target.value) / 100 })}
              />
            </label>
            <label className="crop-slider">
              <span>Ausschnittgröße</span>
              <input
                type="range"
                disabled={working || disabled}
                min={25}
                max={100}
                value={Math.round(cropBox.width * 100)}
                onChange={(e) => {
                  const w = Number(e.target.value) / 100;
                  updateCrop({ width: w, height: Math.min(1, w * 0.72) });
                }}
              />
            </label>
          </div>

          {previewUrl && cropped && (
            <div className="crop-preview-box">
              <div className="row-between" style={{ marginBottom: '0.375rem' }}>
                <span
                  className="section-heading"
                  style={{
                    margin: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.375rem',
                  }}
                >
                  <Crop size={14} aria-hidden="true" />
                  Zugeschnittener Ausschnitt
                </span>
                <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                  {cropped.width}×{cropped.height} · {Math.max(1, Math.round(cropped.bytes / 1024))}{' '}
                  KB
                </span>
              </div>
              <img
                src={previewUrl}
                alt="Vorschau des gewählten Ausschnitts"
                className="crop-preview-img"
              />
              <p className="muted" style={{ margin: '0.375rem 0 0 0', fontSize: '0.8125rem' }}>
                {productPhoto
                  ? 'Name und Marke oder Verlag sollten gut lesbar sein.'
                  : 'Falls das Oval hier schon gut lesbar ist, kannst du die Nummer direkt unten eintippen – OCR nur bei Bedarf starten.'}
              </p>
            </div>
          )}

          <div className="row-between">
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={disabled || working || !cropped}
              onClick={() => void handleSendOcr()}
            >
              <Sparkles size={15} aria-hidden="true" />
              {working ? 'Sende …' : 'Mit OCR auslesen'}
            </button>
            <button
              type="button"
              className="btn btn--danger btn--sm"
              disabled={working}
              onClick={handleDiscard}
            >
              <Trash2 size={15} aria-hidden="true" />
              Foto verwerfen
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
