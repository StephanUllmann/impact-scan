export interface CropBox {
  /** Normalized 0..1 left offset */
  x: number;
  /** Normalized 0..1 top offset */
  y: number;
  /** Normalized 0..1 width */
  width: number;
  /** Normalized 0..1 height */
  height: number;
}

export const DEFAULT_OVAL_CROP: CropBox = {
  x: 0.15,
  y: 0.25,
  width: 0.7,
  height: 0.5,
};

export interface CropPixels {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dw: number;
  dh: number;
}

export interface CroppedImageResult {
  blob: Blob;
  width: number;
  height: number;
  bytes: number;
  mimeType: 'image/jpeg';
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

/**
 * Computes exact source crop pixels and bounded output dimensions (never upscaling).
 */
export function computeCropPixels(
  srcWidth: number,
  srcHeight: number,
  cropBox: CropBox,
  maxDimension: number = 1024
): CropPixels {
  const safeW = Math.max(1, Math.round(srcWidth));
  const safeH = Math.max(1, Math.round(srcHeight));
  const x = clamp(cropBox.x, 0, 0.95);
  const y = clamp(cropBox.y, 0, 0.95);
  const width = clamp(cropBox.width, 0.05, 1 - x);
  const height = clamp(cropBox.height, 0.05, 1 - y);

  const sx = Math.round(safeW * x);
  const sy = Math.round(safeH * y);
  const sw = Math.max(1, Math.min(safeW - sx, Math.round(safeW * width)));
  const sh = Math.max(1, Math.min(safeH - sy, Math.round(safeH * height)));

  const longest = Math.max(sw, sh);
  const scale = longest > maxDimension ? maxDimension / longest : 1;
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  return { sx, sy, sw, sh, dw, dh };
}

function canvasToBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Bild konnte nicht komprimiert werden.'));
          return;
        }
        resolve(blob);
      },
      'image/jpeg',
      quality
    );
  });
}

/**
 * Crops the selected label region onto a fresh canvas (automatically stripping EXIF/GPS metadata)
 * and compresses as JPEG within maxDimension and maxBytes.
 */
export async function cropAndCompressImage(
  source: HTMLImageElement | HTMLVideoElement | ImageBitmap,
  cropBox: CropBox = DEFAULT_OVAL_CROP,
  options: { maxDimension?: number; maxBytes?: number; initialQuality?: number } = {}
): Promise<CroppedImageResult> {
  const maxDimension = options.maxDimension ?? 1024;
  const maxBytes = options.maxBytes ?? 350 * 1024;
  const hardLimitBytes = 950 * 1024;

  const srcWidth =
    source instanceof HTMLVideoElement
      ? source.videoWidth
      : source instanceof HTMLImageElement
        ? source.naturalWidth || source.width
        : source.width;
  const srcHeight =
    source instanceof HTMLVideoElement
      ? source.videoHeight
      : source instanceof HTMLImageElement
        ? source.naturalHeight || source.height
        : source.height;

  if (srcWidth < 16 || srcHeight < 16) {
    throw new Error('Bildquelle noch nicht bereit oder zu klein.');
  }

  const px = computeCropPixels(srcWidth, srcHeight, cropBox, maxDimension);
  const canvas = document.createElement('canvas');
  canvas.width = px.dw;
  canvas.height = px.dh;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas-Kontext für Bildzuschnitt nicht verfügbar.');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, px.sx, px.sy, px.sw, px.sh, 0, 0, px.dw, px.dh);

  const qualities = [options.initialQuality ?? 0.86, 0.74, 0.62, 0.5];
  let bestBlob: Blob | null = null;
  for (const q of qualities) {
    const blob = await canvasToBlob(canvas, q);
    bestBlob = blob;
    if (blob.size <= maxBytes) {
      break;
    }
  }

  if (!bestBlob || bestBlob.size > hardLimitBytes) {
    throw new Error('Ausschnitt bleibt zu groß – bitte enger auf das Kennzeichen zuschneiden.');
  }

  return {
    blob: bestBlob,
    width: px.dw,
    height: px.dh,
    bytes: bestBlob.size,
    mimeType: 'image/jpeg',
  };
}

export function loadImageFile(file: File | Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Bilddatei konnte nicht gelesen werden.'));
    };
    img.src = url;
  });
}
