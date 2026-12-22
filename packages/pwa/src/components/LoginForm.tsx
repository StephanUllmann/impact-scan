import { useRef, useState } from 'react';
import { AccessExpiredError, ApiError } from '../services/api.js';

export function LoginForm({
  login,
  online,
}: {
  /** Resolves to false if the device holds data of another person that must be deleted first. */
  login: (code: string, replacePerson: boolean) => Promise<boolean>;
  online: boolean;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [otherPerson, setOtherPerson] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  async function submit(replacePerson: boolean) {
    setBusy(true);
    setError('');
    try {
      if (await login(code, replacePerson)) return;
      setOtherPerson(true);
      input.current?.focus(); // The focused button is replaced by the question.
    } catch (err) {
      setError(
        err instanceof AccessExpiredError || err instanceof ApiError
          ? err.message
          : 'Anmelden nicht möglich. Bitte Verbindung prüfen.'
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="banner"
      aria-label="Anmelden"
      onSubmit={(e) => {
        e.preventDefault();
        // Deleting needs its own click, not a second Enter.
        if (!otherPerson) void submit(false);
      }}
    >
      <div className="stack" style={{ flex: 1 }}>
        <div role="alert">
          {otherPerson ? (
            <>
              <strong>Auf diesem Gerät liegen Daten einer anderen Person.</strong> Wenn du
              fortfährst, werden alle lokalen Daten endgültig gelöscht. Dazu gehören Verlauf,
              Themen, Entscheidungen, offene Scans, Etikettenfotos und noch nicht übertragene
              Änderungen.
            </>
          ) : (
            <>
              <strong>Bitte anmelden.</strong> Gespeicherte Produkte und offene Scans bleiben auf
              diesem Gerät verfügbar.
            </>
          )}
        </div>
        <label className="field-label">
          Zugangscode
          <input
            ref={input}
            type="password"
            className="text-input"
            autoComplete="current-password"
            required
            maxLength={128}
            readOnly={otherPerson}
            aria-invalid={error !== ''}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        <div className="input-row">
          {otherPerson ? (
            <>
              <button
                type="button"
                className="btn btn--sm"
                disabled={busy}
                onClick={() => {
                  setOtherPerson(false);
                  input.current?.focus();
                }}
              >
                Abbrechen
              </button>
              <button
                type="button"
                className="btn btn--sm"
                disabled={!online || busy}
                onClick={() => void submit(true)}
              >
                Daten löschen und anmelden
              </button>
            </>
          ) : (
            <button className="btn btn--sm" disabled={!online || busy || !code.trim()}>
              Anmelden
            </button>
          )}
        </div>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </form>
  );
}
