import { validateGtin } from '@impact-scan/shared';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import zxingWasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';

export type BarcodeEngineKind = 'native' | 'wasm';

interface NativeBarcodeDetector {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue: string; format: string }>>;
}

declare global {
  interface Window {
    BarcodeDetector?: {
      new (options?: { formats?: string[] }): NativeBarcodeDetector;
      getSupportedFormats?: () => Promise<string[]>;
    };
  }
}

let wasmPrepared = false;

async function ensureLocalWasmReady(): Promise<void> {
  if (wasmPrepared) return;
  prepareZXingModule({
    overrides: {
      locateFile: () => zxingWasmUrl,
    },
  });
  wasmPrepared = true;
}

/**
 * Suppresses duplicate camera hits for the same GTIN within a cooldown window
 * so holding a pack in front of the lens never triggers duplicate scans.
 */
export class ScannerDeduplicator {
  private lastGtin: string | null = null;
  private lastSeenMs = 0;

  constructor(private readonly cooldownMs: number = 3500) {}

  shouldAccept(gtin: string, nowMs: number = Date.now()): boolean {
    if (this.lastGtin === gtin && nowMs - this.lastSeenMs < this.cooldownMs) {
      return false;
    }
    this.lastGtin = gtin;
    this.lastSeenMs = nowMs;
    return true;
  }

  reset(): void {
    this.lastGtin = null;
    this.lastSeenMs = 0;
  }
}

export interface BarcodeDecoder {
  engine: BarcodeEngineKind;
  decodeFromVideo(video: HTMLVideoElement, canvas: HTMLCanvasElement): Promise<string | null>;
}

const TARGET_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'itf'];

/**
 * Creates a local-only barcode decoder:
 * uses native BarcodeDetector when available with EAN support, otherwise uses
 * locally bundled zxing-wasm (precached by Service Worker — zero network dependency).
 */
export async function createBarcodeDecoder(): Promise<BarcodeDecoder> {
  if (typeof window !== 'undefined' && typeof window.BarcodeDetector === 'function') {
    try {
      const supported = window.BarcodeDetector.getSupportedFormats
        ? await window.BarcodeDetector.getSupportedFormats()
        : TARGET_FORMATS;
      if (supported.includes('ean_13')) {
        const detector = new window.BarcodeDetector({
          formats: TARGET_FORMATS.filter((f) => supported.includes(f)),
        });
        return {
          engine: 'native',
          async decodeFromVideo(video) {
            if (video.readyState < 2 || video.videoWidth === 0) return null;
            const results = await detector.detect(video);
            for (const item of results) {
              const check = validateGtin(item.rawValue);
              if (check.ok) return check.gtin;
            }
            return null;
          },
        };
      }
    } catch {
      // Fall back to local WASM decoder
    }
  }

  await ensureLocalWasmReady();

  return {
    engine: 'wasm',
    async decodeFromVideo(video, canvas) {
      if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
        return null;
      }
      const targetW = Math.min(video.videoWidth, 960);
      const scale = targetW / video.videoWidth;
      const targetH = Math.round(video.videoHeight * scale);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, targetW, targetH);
      const imageData = ctx.getImageData(0, 0, targetW, targetH);

      const results = await readBarcodes(imageData, {
        formats: ['EAN-13', 'EAN-8', 'UPC-A', 'ITF'],
        tryHarder: false,
        maxNumberOfSymbols: 2,
      });

      for (const item of results) {
        const check = validateGtin(item.text);
        if (check.ok) return check.gtin;
      }
      return null;
    },
  };
}
