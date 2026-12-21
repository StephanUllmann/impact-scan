import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { OwnershipReportSchema, type OwnershipReport, type Product } from '@impact-scan/shared';

function preview(text: string) {
  try {
    return OwnershipReportSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

export function OwnershipImport({
  products,
  submit,
  online,
}: {
  products: Product[];
  submit: (value: OwnershipReport) => Promise<void>;
  online: boolean;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const report = preview(text);
  const product = products.find((item) => item.gtin === report?.gtin);
  const action = report?.action;
  async function save() {
    if (!report || !product || busy) return;
    setBusy(true);
    try {
      await submit(report);
      setText('');
      setMessage('Angaben übernommen.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Import fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="fold">
      <summary>
        Eigentumsnachweise importieren
        <ChevronDown size={18} aria-hidden="true" />
      </summary>
      <div className="fold-body">
        <p className="muted">
          Nur einzeln geprüfte öffentliche Belege übernehmen. Die App prüft die Angaben auf
          Vollständigkeit. Den Inhalt der Quellen musst du selbst prüfen.
        </p>
        <label className="field-label" htmlFor="ownership">
          Geprüfte Angaben als JSON
        </label>
        <textarea
          id="ownership"
          className="text-input"
          rows={5}
          value={text}
          maxLength={32000}
          disabled={busy}
          onChange={(event) => {
            setText(event.target.value);
            setMessage('');
          }}
        />
        {text && !report && <p role="alert">Format, Datumsangaben und Quellen prüfen.</p>}
        {report && (
          <>
            <p>
              {product?.name ?? 'Produkt nicht im aktuellen Katalog'} · {report.gtin}
            </p>
            <p>
              {[report.publisher.name, report.group?.name, report.person.name]
                .filter(Boolean)
                .join(' → ')}
            </p>
            {action && (
              <p>
                Rechtsextremismus und dessen Unterstützung · {action.recipient} ({action.country}) ·{' '}
                {action.occurredOn}
              </p>
            )}
            <ul>
              {[
                report.publisher.evidence,
                report.group?.evidence,
                report.person.evidence,
                action?.evidence,
                action?.classification,
              ].map(
                (proof) =>
                  proof && (
                    <li key={proof.id}>
                      <a href={proof.url} target="_blank" rel="noreferrer">
                        {proof.sourceName} · {proof.citationLocator}
                      </a>
                    </li>
                  )
              )}
            </ul>
            <button
              type="button"
              className="btn btn--primary"
              disabled={!online || busy || !product}
              onClick={() => void save()}
            >
              Geprüfte Angaben übernehmen
            </button>
          </>
        )}
        <p role="status">{message}</p>
      </div>
    </details>
  );
}
