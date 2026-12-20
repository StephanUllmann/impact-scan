import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LabelPhotoCapture } from '../src/components/LabelPhotoCapture.js';
import * as crop from '../src/services/imageCrop.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('blocks submission while recropping and ignores an older preview that finishes last', async () => {
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() });
  vi.spyOn(crop, 'loadImageFile').mockResolvedValue(new Image());
  const image = (width: number): crop.CroppedImageResult => ({
    blob: new Blob([String(width)]),
    width,
    height: 50,
    bytes: 42,
    mimeType: 'image/jpeg',
  });
  const latest = image(300);
  let resolveOld!: (value: crop.CroppedImageResult) => void;
  const old = new Promise<crop.CroppedImageResult>((resolve) => {
    resolveOld = resolve;
  });
  const encode = vi
    .spyOn(crop, 'cropAndCompressImage')
    .mockResolvedValueOnce(image(100))
    .mockReturnValueOnce(old)
    .mockResolvedValueOnce(latest);
  const send = vi.fn<(blob: Blob) => Promise<void>>().mockResolvedValue(undefined);
  render(<LabelPhotoCapture onSubmitPhoto={send} />);
  fireEvent.change(screen.getByLabelText(/Etikett fotografieren/), {
    target: { files: [new File(['test'], 'photo.jpg')] },
  });
  await screen.findByText(/100×50/);
  const button = screen.getByRole('button', { name: /Mit OCR auslesen/ }) as HTMLButtonElement;
  const slider = screen.getByRole('slider', { name: /Links/ });
  fireEvent.change(slider, { target: { value: '10' } });
  expect(button.disabled).toBe(true);
  await waitFor(() => expect(encode).toHaveBeenCalledTimes(2));
  fireEvent.change(slider, { target: { value: '5' } });
  await screen.findByText(/300×50/);
  await act(async () => resolveOld(image(200)));
  expect(screen.getByText(/300×50/)).toBeTruthy();
  fireEvent.click(button);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0]?.[0]).toBe(latest.blob);
});
