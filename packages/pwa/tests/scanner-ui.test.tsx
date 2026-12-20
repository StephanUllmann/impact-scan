import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ScannerView } from '../src/components/ScannerView.js';
import { ScannerDeduplicator } from '../src/services/barcodeScanner.js';

const decodeFromVideoMock = vi.fn(async () => null);

vi.mock('../src/services/barcodeScanner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/barcodeScanner.js')>();
  return {
    ...actual,
    createBarcodeDecoder: vi.fn(async () => ({
      engine: 'native' as const,
      decodeFromVideo: decodeFromVideoMock,
    })),
  };
});

interface FakeTrack {
  stop: ReturnType<typeof vi.fn>;
  readyState: 'live' | 'ended';
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emitEnded: () => void;
}

function createFakeStream(): { stream: MediaStream; track: FakeTrack } {
  const listeners = new Set<() => void>();
  const track: FakeTrack = {
    readyState: 'live',
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
    addEventListener: vi.fn((event: string, cb: () => void) => {
      if (event === 'ended') listeners.add(cb);
    }),
    removeEventListener: vi.fn((event: string, cb: () => void) => {
      if (event === 'ended') listeners.delete(cb);
    }),
    emitEnded: () => {
      track.readyState = 'ended';
      for (const cb of listeners) cb();
    },
  };
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

// The manual-entry button is also shown while starting, so check the scan frame instead.
function expectCameraActive() {
  expect(document.querySelector('.camera-frame')).not.toBeNull();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: undefined,
  });
});

describe('ScannerView manual entry fallback (A19) and camera hit deduplication', () => {
  it('A19: shows readable error on invalid check digit, preserves input, and proceeds after correction', async () => {
    const onScan = vi.fn(async () => {});
    const onOpenDetail = vi.fn();

    render(
      <ScannerView
        latestScan={null}
        topics={[]}
        activeCriteria={[]}
        onScanGtin={onScan}
        onOpenDetail={onOpenDetail}
      />
    );

    const input = screen.getByLabelText(/Barcode manuell eingeben/i) as HTMLInputElement;
    const submitBtn = screen.getByRole('button', { name: 'Prüfen' });

    // Enter invalid check digit (3017620422004 instead of 3017620422003)
    fireEvent.change(input, { target: { value: '3017620422004' } });
    fireEvent.click(submitBtn);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Prüfziffer');
    expect(input.value).toBe('3017620422004'); // Input preserved for easy editing!
    expect(onScan).not.toHaveBeenCalled();

    // Fix check digit -> submits cleanly
    fireEvent.change(input, { target: { value: '3017620422003' } });
    fireEvent.click(submitBtn);

    expect(onScan).toHaveBeenCalledWith('3017620422003');
  });

  it('suppresses rapid duplicate camera barcode hits while accepting different barcodes immediately', () => {
    const dedup = new ScannerDeduplicator(3500);
    expect(dedup.shouldAccept('3017620422003', 1000)).toBe(true);
    expect(dedup.shouldAccept('3017620422003', 2000)).toBe(false);
    expect(dedup.shouldAccept('4008452027589', 2100)).toBe(true);
    expect(dedup.shouldAccept('3017620422003', 2200)).toBe(true);
    expect(dedup.shouldAccept('3017620422003', 6000)).toBe(true);
  });
});

describe('ScannerView camera lifecycle and PWA/browser handoff', () => {
  it('releases the camera when hidden and restarts it when returning to foreground', async () => {
    const first = createFakeStream();
    const second = createFakeStream();
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const { container } = render(
      <ScannerView
        latestScan={null}
        topics={[]}
        activeCriteria={[]}
        onScanGtin={vi.fn(async () => {})}
        onOpenDetail={vi.fn()}
      />
    );

    const video = container.querySelector('video') as HTMLVideoElement;
    // Must not use HTML hidden (display: none !important) which breaks mobile play()
    expect(video.hasAttribute('hidden')).toBe(false);

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expectCameraActive();
    });

    // Switch away (e.g. from Ecosia tab to installed PWA): camera lock must be released
    act(() => {
      setVisibilityState('hidden');
    });

    expect(first.track.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBeNull();

    // Return to foreground: camera must restart automatically
    act(() => {
      setVisibilityState('visible');
    });

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expectCameraActive();
    });
    expect(second.track.stop).not.toHaveBeenCalled();
  });

  it('stops acquired tracks when video.play() fails and lets the user retry starting the camera', async () => {
    const first = createFakeStream();
    const second = createFakeStream();
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValueOnce(new DOMException('Playback aborted', 'AbortError'))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    render(
      <ScannerView
        latestScan={null}
        topics={[]}
        activeCriteria={[]}
        onScanGtin={vi.fn(async () => {})}
        onOpenDetail={vi.fn()}
      />
    );

    // Must release track on failure so it does not leak a camera lock
    await waitFor(() => {
      expect(first.track.stop).toHaveBeenCalledTimes(1);
    });

    const retryBtn = await screen.findByRole('button', { name: /Kamera erneut starten/i });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(playSpy).toHaveBeenCalledTimes(2);
      expectCameraActive();
    });
  });

  it('pauses the camera while paused=true (e.g. DetailSheet open) and resumes afterwards', async () => {
    const first = createFakeStream();
    const second = createFakeStream();
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    const props = {
      latestScan: null,
      topics: [],
      activeCriteria: [],
      onScanGtin: vi.fn(async () => {}),
      onOpenDetail: vi.fn(),
    };

    const { rerender } = render(<ScannerView {...props} paused={false} />);

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(1);
    });

    rerender(<ScannerView {...props} paused />);
    expect(first.track.stop).toHaveBeenCalledTimes(1);

    rerender(<ScannerView {...props} paused={false} />);
    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(2);
    });
  });

  it('recovers automatically from a transient NotReadableError when another tab releases the camera', async () => {
    const recovered = createFakeStream();
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('Device in use', 'NotReadableError'))
      .mockResolvedValueOnce(recovered.stream);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    render(
      <ScannerView
        latestScan={null}
        topics={[]}
        activeCriteria={[]}
        onScanGtin={vi.fn(async () => {})}
        onOpenDetail={vi.fn()}
      />
    );

    await waitFor(
      () => {
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expectCameraActive();
      },
      { timeout: 2500 }
    );
  });

  it('shows recovery action when the OS forcibly ends an active camera track', async () => {
    const first = createFakeStream();
    const second = createFakeStream();
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

    render(
      <ScannerView
        latestScan={null}
        topics={[]}
        activeCriteria={[]}
        onScanGtin={vi.fn(async () => {})}
        onOpenDetail={vi.fn()}
      />
    );

    await waitFor(() => {
      expectCameraActive();
    });

    act(() => {
      first.track.emitEnded();
    });

    const retryBtn = await screen.findByRole('button', { name: /Kamera erneut starten/i });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expectCameraActive();
    });
  });

  it('starts the camera only once when pageshow fires during the initial start', async () => {
    const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    render(
      <ScannerView
        latestScan={null}
        topics={[]}
        activeCriteria={[]}
        onScanGtin={vi.fn(async () => {})}
        onOpenDetail={vi.fn()}
      />
    );

    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });

    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalled();
    });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });
});
