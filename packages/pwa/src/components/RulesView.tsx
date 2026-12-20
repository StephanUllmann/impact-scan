import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { Actor, PersonalDecision, RuleProfile } from '@impact-scan/shared';

interface RulesViewProps {
  ruleProfile: RuleProfile;
  actors: Actor[];
  decisions: PersonalDecision[];
  onChangeRuleProfile: (next: RuleProfile) => Promise<void>;
  onAddActorExclusion: (actorId: string, note: string) => Promise<void>;
  onRemoveDecision: (decisionId: string) => Promise<void>;
}

const AVAILABLE_CRITERIA: Array<{ id: string; label: string; description: string }> = [
  {
    id: 'environment',
    label: 'Umweltverstöße (letzte 36 Monate)',
    description: 'Bestands- oder rechtskräftig festgestellte Umweltverstöße (🟠 Bedenken).',
  },
  {
    id: 'labor',
    label: 'Arbeitsrechtsverstöße (letzte 36 Monate)',
    description: 'Bestands- oder rechtskräftig festgestellte Arbeitsrechtsverstöße (🟠 Bedenken).',
  },
];

export function RulesView({
  ruleProfile,
  actors,
  decisions,
  onChangeRuleProfile,
  onAddActorExclusion,
  onRemoveDecision,
}: RulesViewProps) {
  const [selectedActorId, setSelectedActorId] = useState(actors[0]?.id ?? '');
  const [note, setNote] = useState('');

  const actorExclusions = decisions.filter((d) => d.decisionKind === 'exclusion_actor');
  const productOverrides = decisions.filter((d) => d.decisionKind === 'override_status');
  const actorMap = new Map(actors.map((a) => [a.id, a]));

  function toggleCriterion(criterionId: string) {
    const exists = ruleProfile.activeCriteria.includes(criterionId);
    const nextCriteria = exists
      ? ruleProfile.activeCriteria.filter((c) => c !== criterionId)
      : [...ruleProfile.activeCriteria, criterionId];
    void onChangeRuleProfile({
      ...ruleProfile,
      activeCriteria: nextCriteria,
    });
  }

  async function handleAddExclusion(e: React.FormEvent) {
    e.preventDefault();
    const targetId = selectedActorId || actors[0]?.id;
    if (!targetId) return;
    await onAddActorExclusion(targetId, note.trim());
    setNote('');
  }

  return (
    <div className="stack">
      <section className="card" aria-label="Aktive Prüfkriterien">
        <h2 className="card-title">Prüfumfang & Startprofil</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Änderungen wirken sofort lokal. Ohne mindestens ein aktives Kriterium gibt es kein Grün.
        </p>

        <div className="stack">
          {AVAILABLE_CRITERIA.map((crit) => {
            const checked = ruleProfile.activeCriteria.includes(crit.id);
            return (
              <label
                key={crit.id}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '0.625rem',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleCriterion(crit.id)}
                  style={{ marginTop: '0.2rem', width: '1.125rem', height: '1.125rem' }}
                />
                <span>
                  <strong>{crit.label}</strong>
                  <br />
                  <span className="muted">{crit.description}</span>
                </span>
              </label>
            );
          })}
        </div>

        {ruleProfile.activeCriteria.length === 0 && (
          <div className="banner banner--warn" style={{ marginTop: '0.75rem' }} role="status">
            Kein Prüfkriterium aktiv – alle Produkte ohne persönlichen Ausschluss bleiben „Unbekannt“.
          </div>
        )}
      </section>

      <section className="card" aria-label="Persönliche Konzern- und Unternehmensausschlüsse">
        <h2 className="card-title">Persönliche Ausschlüsse (🔴 Meiden)</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Ausgewählte Unternehmen oder Konzerne lösen bei nachweislich kontrollierten Marken sofort
          „Meiden“ aus. Ausschlüsse bleiben bei Datenaktualisierungen erhalten.
        </p>

        {actors.length > 0 ? (
          <form onSubmit={handleAddExclusion} className="stack">
            <label htmlFor="exclude-actor-select" className="section-heading" style={{ marginBottom: 0 }}>
              Akteur ausschließen
            </label>
            <select
              id="exclude-actor-select"
              className="text-input"
              value={selectedActorId || actors[0]?.id || ''}
              onChange={(e) => setSelectedActorId(e.target.value)}
            >
              {actors.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.kind})
                </option>
              ))}
            </select>
            <div className="input-row">
              <input
                type="text"
                className="text-input"
                aria-label="Begründung für den Ausschluss"
                placeholder="Optionale eigene Notiz"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              <button type="submit" className="btn btn--primary">
                Ausschließen
              </button>
            </div>
          </form>
        ) : (
          <p className="muted">
            Erst Offline-Stand laden, um Unternehmen aus dem Datenbestand auszuwählen.
          </p>
        )}

        {actorExclusions.length > 0 && (
          <ul className="detail-list" style={{ marginTop: '0.75rem' }}>
            {actorExclusions.map((dec) => (
              <li key={dec.id} className="row-between">
                <div>
                  <strong>{actorMap.get(dec.targetId)?.name ?? dec.targetId}</strong>
                  {dec.note && <div className="muted">{dec.note}</div>}
                </div>
                <button
                  type="button"
                  className="btn btn--danger btn--sm"
                  aria-label="Ausschluss entfernen"
                  onClick={() => void onRemoveDecision(dec.id)}
                >
                  <Trash2 size={15} aria-hidden="true" />
                  Entfernen
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {productOverrides.length > 0 && (
        <section className="card" aria-label="Eigene Produkteinschätzungen">
          <h2 className="card-title">Eigene Produkteinschätzungen ({productOverrides.length})</h2>
          <ul className="detail-list">
            {productOverrides.map((dec) => (
              <li key={dec.id} className="row-between">
                <div>
                  <strong className="mono">GTIN {dec.targetId}</strong> · Status:{' '}
                  <strong>{dec.overrideStatus}</strong>
                  {dec.note && <div className="muted">{dec.note}</div>}
                </div>
                <button
                  type="button"
                  className="btn btn--danger btn--sm"
                  onClick={() => void onRemoveDecision(dec.id)}
                >
                  Aufheben
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
