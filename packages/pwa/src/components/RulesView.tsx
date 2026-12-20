import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  formatRoleDe,
  type Actor,
  type DonationExclusionRule,
  type PersonalDecision,
  type RelationshipRole,
  type RuleProfile,
} from '@impact-scan/shared';

interface RulesViewProps {
  ruleProfile: RuleProfile;
  actors: Actor[];
  decisions: PersonalDecision[];
  onChangeRuleProfile: (next: RuleProfile) => Promise<void>;
  onAddActorExclusion: (actorId: string, note: string) => Promise<void>;
  onAddDonationExclusion?: (rule: Omit<DonationExclusionRule, 'id'>, note: string) => Promise<void>;
  onRemoveDecision: (decisionId: string) => Promise<void>;
}

const AVAILABLE_CRITERIA: Array<{ id: string; label: string; description: string }> = [
  {
    id: 'environment',
    label: 'Umweltverstöße',
    description: 'Bestands- oder rechtskräftig festgestellte Umweltverstöße (🟠 Bedenken).',
  },
  {
    id: 'labor',
    label: 'Arbeitsrechtsverstöße',
    description: 'Bestands- oder rechtskräftig festgestellte Arbeitsrechtsverstöße (🟠 Bedenken).',
  },
  {
    id: 'political_donation:major_35k',
    label: 'Großspenden-Prüfumfang (> 35.000 €)',
    description: 'Verlangt dokumentierte DIP-Prüfung auf veröffentlichte Unternehmens-Großspenden für Grün.',
  },
];

const SELECTABLE_ROLES: RelationshipRole[] = [
  'brand_owned_by',
  'manufactured_by',
  'packaged_by',
  'operated_by',
  'owned_by',
  'controlled_by',
];

export function RulesView({
  ruleProfile,
  actors,
  decisions,
  onChangeRuleProfile,
  onAddActorExclusion,
  onAddDonationExclusion,
  onRemoveDecision,
}: RulesViewProps) {
  const [selectedActorId, setSelectedActorId] = useState(actors[0]?.id ?? '');
  const [note, setNote] = useState('');

  // Donation exclusion rule form state
  const [recipient, setRecipient] = useState('');
  const [minAmountEur, setMinAmountEur] = useState('35000');
  const [donationLookbackMonths, setDonationLookbackMonths] = useState('60');
  const [selectedRoles, setSelectedRoles] = useState<RelationshipRole[]>([]);
  const [donationNote, setDonationNote] = useState('');
  const [donationError, setDonationError] = useState<string | null>(null);

  const actorExclusions = decisions.filter((d) => d.decisionKind === 'exclusion_actor');
  const donationExclusions = decisions.filter(
    (d) => d.decisionKind === 'exclusion_donation' && d.donationRule
  );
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

  function handleLookbackChange(months: number) {
    if (!Number.isFinite(months) || months < 1) return;
    void onChangeRuleProfile({
      ...ruleProfile,
      violationLookbackMonths: months,
    });
  }

  function toggleDonationRole(role: RelationshipRole) {
    setSelectedRoles((prev) =>
      prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role]
    );
  }

  async function handleAddExclusion(e: React.FormEvent) {
    e.preventDefault();
    const targetId = selectedActorId || actors[0]?.id;
    if (!targetId) return;
    await onAddActorExclusion(targetId, note.trim());
    setNote('');
  }

  async function handleAddDonationRule(e: React.FormEvent) {
    e.preventDefault();
    const cleanRecipient = recipient.trim();
    if (!cleanRecipient) {
      setDonationError('Bitte einen Empfänger (z. B. Parteiname) angeben.');
      return;
    }
    const eurValue = Number.parseFloat(minAmountEur.replace(',', '.'));
    if (!Number.isFinite(eurValue) || eurValue < 0) {
      setDonationError('Bitte einen gültigen Mindestbetrag in Euro angeben.');
      return;
    }
    const lookback = Number.parseInt(donationLookbackMonths, 10);
    if (!Number.isFinite(lookback) || lookback < 1 || lookback > 240) {
      setDonationError('Rückschauzeitraum muss zwischen 1 und 240 Monaten liegen.');
      return;
    }

    setDonationError(null);
    if (!onAddDonationExclusion) return;
    await onAddDonationExclusion(
      {
        recipient: cleanRecipient,
        minAmountCents: Math.max(1, Math.round(eurValue * 100)),
        lookbackMonths: lookback,
        ...(selectedRoles.length > 0 ? { roles: selectedRoles } : {}),
      },
      donationNote.trim()
    );
    setRecipient('');
    setDonationNote('');
    setSelectedRoles([]);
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

        <div className="input-row" style={{ marginTop: '0.75rem', alignItems: 'center' }}>
          <label htmlFor="lookback-months-select" className="muted">
            Rückschaufrist für Verstöße:
          </label>
          <select
            id="lookback-months-select"
            className="text-input"
            style={{ maxWidth: '12rem' }}
            value={String(ruleProfile.violationLookbackMonths)}
            onChange={(e) => handleLookbackChange(Number.parseInt(e.target.value, 10))}
          >
            <option value="12">12 Monate</option>
            <option value="24">24 Monate</option>
            <option value="36">36 Monate (Standard)</option>
            <option value="60">60 Monate</option>
          </select>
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

      <section className="card" aria-label="Persönliche Spenden-Ausschlussregeln">
        <h2 className="card-title">Unternehmensspenden-Regeln (🔴 Meiden)</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Veröffentlichte Unternehmensspenden (Bundestag DIP) sind zunächst sachliche Hinweise.
          Hier kannst du eigene Ausschlussregeln nach Empfänger, Mindestbetrag, Zeitraum und Rolle festlegen.
          Privatspenden werden niemals Unternehmen zugerechnet. Ein reiner Großspenden-Check
          deckt nur Mindestbeträge über 35.000 € und den jeweils geprüften Zeitraum ab.
        </p>

        {onAddDonationExclusion && (
          <form onSubmit={handleAddDonationRule} className="stack" noValidate>
            <div className="input-row">
              <input
                type="text"
                className="text-input"
                aria-label="Spendenempfänger"
                placeholder="Empfänger / Partei (z. B. Partei A)"
                value={recipient}
                onChange={(e) => {
                  setRecipient(e.target.value);
                  if (donationError) setDonationError(null);
                }}
              />
            </div>
            <div className="input-row">
              <label style={{ flex: 1 }}>
                <span className="muted" style={{ display: 'block', fontSize: '0.8125rem' }}>
                  Mindestbetrag (€)
                </span>
                <input
                  type="number"
                  min={0}
                  step={0.01}
                  className="text-input mono"
                  aria-label="Mindestbetrag in Euro"
                  value={minAmountEur}
                  onChange={(e) => setMinAmountEur(e.target.value)}
                />
              </label>
              <label style={{ flex: 1 }}>
                <span className="muted" style={{ display: 'block', fontSize: '0.8125rem' }}>
                  Rückschau (Monate)
                </span>
                <input
                  type="number"
                  min={1}
                  max={240}
                  className="text-input mono"
                  aria-label="Rückschau in Monaten"
                  value={donationLookbackMonths}
                  onChange={(e) => setDonationLookbackMonths(e.target.value)}
                />
              </label>
            </div>

            <div>
              <span className="muted" style={{ display: 'block', fontSize: '0.8125rem', marginBottom: '0.25rem' }}>
                Rollen einschränken (leer = alle bestätigten Rollen):
              </span>
              <div className="chip-grid">
                {SELECTABLE_ROLES.map((role) => {
                  const active = selectedRoles.includes(role);
                  return (
                    <button
                      key={role}
                      type="button"
                      className={`chip ${active ? 'chip--active' : ''}`}
                      aria-pressed={active}
                      onClick={() => toggleDonationRole(role)}
                    >
                      {formatRoleDe(role)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="input-row">
              <input
                type="text"
                className="text-input"
                aria-label="Notiz zur Spendenregel"
                placeholder="Optionale eigene Notiz"
                value={donationNote}
                onChange={(e) => setDonationNote(e.target.value)}
              />
              <button type="submit" className="btn btn--primary">
                Regel hinzufügen
              </button>
            </div>
            {donationError && (
              <p className="field-error" role="alert">
                {donationError}
              </p>
            )}
          </form>
        )}

        {donationExclusions.length > 0 && (
          <ul className="detail-list" style={{ marginTop: '0.75rem' }}>
            {donationExclusions.map((dec) => {
              const rule = dec.donationRule!;
              const eur = (rule.minAmountCents / 100).toLocaleString('de-DE', {
                maximumFractionDigits: 2,
              });
              return (
                <li key={dec.id} className="row-between">
                  <div>
                    <strong>{rule.recipient}</strong> · ab {eur} € · letzte {rule.lookbackMonths} Monate
                    {rule.roles && rule.roles.length > 0 && (
                      <div className="muted">
                        Rollen: {rule.roles.map((r) => formatRoleDe(r)).join(', ')}
                      </div>
                    )}
                    {dec.note && <div className="muted">{dec.note}</div>}
                  </div>
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    aria-label={`Spendenregel ${rule.recipient} entfernen`}
                    onClick={() => void onRemoveDecision(dec.id)}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                    Entfernen
                  </button>
                </li>
              );
            })}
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
