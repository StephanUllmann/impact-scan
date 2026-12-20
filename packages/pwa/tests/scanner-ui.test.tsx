import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ScannerView } from '../src/components/ScannerView.js';
import { ScannerDeduplicator } from '../src/services/barcodeScanner.js';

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
