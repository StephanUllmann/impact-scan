import 'fake-indexeddb/auto';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { App } from '../src/App.js';

it('navigates through the protected API instead of reloading the cached app on Access expiry', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ error: 'access_session_expired' }, { status: 401 })
  );
  const view = render(<App />);
  try {
    const link = await screen.findByRole('link', { name: 'Anmelden' });
    expect(link.getAttribute('href')).toBe('/api/login');
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});
