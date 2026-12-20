import { useState } from 'react';
import { ChevronDown, Plus, Trash2, X } from 'lucide-react';
import {
  DEFAULT_TOPICS,
  formatRoleDe,
  supportedTopicId,
  topicCriterion,
  topicReason,
  type Actor,
  type DonationExclusionRule,
  type EventRecord,
  type PersonalDecision,
  type RelationshipRole,
  type RuleProfile,
  type Topic,
} from '@impact-scan/shared';
import { TopicTile } from './Pictogram.js';

interface RulesViewProps {
  ruleProfile: RuleProfile;
  actors: Actor[];
  events?: EventRecord[];
  decisions: PersonalDecision[];
  onChangeRuleProfile: (next: RuleProfile) => Promise<void>;
  onAddActorExclusion: (actorId: string, note: string) => Promise<void>;
  onAddDonationExclusion?: (rule: Omit<DonationExclusionRule, 'id'>, note: string) => Promise<void>;
  onRemoveDecision: (decisionId: string) => Promise<void>;
}

const MAJOR_DONATIONS = 'political_donation:major_35k';

const EXTRA_CRITERIA = [
  {
    id: 'environment',
    label: 'Umweltverstöße',
    description: 'Rechtskräftig festgestellte Verstöße.',
  },
  {
    id: 'labor',
    label: 'Arbeitsrechtsverstöße',
    description: 'Rechtskräftig festgestellte Verstöße.',
  },
];

const TOPIC_DESCRIPTIONS: Record<string, string> = {
  far_right: 'Belegte Spenden und öffentliche Unterstützung durch Firma, Konzern oder Eigentümer.',
  russia_war: 'Belegte Unterstützung durch Firma, Konzern oder Eigentümer.',
  petro: 'Firma, Konzern oder Eigentümer im Öl- und Gasgeschäft.',
};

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
  events = [],
  decisions,
  onChangeRuleProfile,
  onAddActorExclusion,
  onAddDonationExclusion,
  onRemoveDecision,
}: RulesViewProps) {
  const [selectedActorId, setSelectedActorId] = useState(actors[0]?.id ?? '');
  const [note, setNote] = useState('');
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const [newTopic, setNewTopic] = useState('');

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

  function changeTopic(topic: Topic, change: Partial<Topic>) {
    void onChangeRuleProfile({
      ...ruleProfile,
      topics: ruleProfile.topics.map((t) => (t.id === topic.id ? { ...t, ...change } : t)),
    });
  }

  function removeTopic(topic: Topic) {
    void onChangeRuleProfile({
      ...ruleProfile,
      topics: ruleProfile.topics.filter((t) => t.id !== topic.id),
      activeCriteria: ruleProfile.activeCriteria.filter((c) => c !== topicCriterion(topic.id)),
    });
  }

  function handleAddTopic(e: React.FormEvent) {
    e.preventDefault();
    const label = newTopic.trim();
    if (!label) return;
    const id = `eigenes-${crypto.randomUUID().slice(0, 8)}`;
    void onChangeRuleProfile({
      ...ruleProfile,
      topics: [...ruleProfile.topics, { id, label, donationRecipients: [], actorIds: [] }],
      activeCriteria: [...ruleProfile.activeCriteria, topicCriterion(id)],
    });
    setNewTopic('');
    setEditingTopicId(id);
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

  const topicSwitch = (criterion: string, label: string, description: string) => (
    <label className="topic-switch">
      <TopicTile criterion={criterion} />
      <span>
        <strong>{label}</strong>
        <span className="muted">{description}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-checked={ruleProfile.activeCriteria.includes(criterion)}
        checked={ruleProfile.activeCriteria.includes(criterion)}
        onChange={() => toggleCriterion(criterion)}
      />
    </label>
  );

  return (
    <div className="page">
      <div>
        <h1>Themen</h1>
        <p>Was möchtest du mit deinem Einkauf nicht unterstützen?</p>
      </div>

      <ul className="topics">
        {ruleProfile.topics.map((topic) => {
          const factCount =
            topic.actorIds.length +
            events.filter((ev) => supportedTopicId(ev) === topic.id || topicReason(ev, topic))
              .length;
          return (
            <li key={topic.id}>
              {topicSwitch(
                topicCriterion(topic.id),
                topic.label,
                TOPIC_DESCRIPTIONS[topic.id] ?? 'Dein eigenes Thema.'
              )}
              <details
                className="topic-edit"
                open={editingTopicId === topic.id}
                onToggle={(e) => {
                  const { open } = e.currentTarget;
                  setEditingTopicId((id) => (open ? topic.id : id === topic.id ? null : id));
                }}
              >
                <summary>
                  <span>
                    {factCount
                      ? `${factCount} ${factCount === 1 ? 'Eintrag' : 'Einträge'} im Bestand`
                      : 'Noch keine Daten im Bestand'}
                  </span>
                  <span className="topic-edit-label">
                    Anpassen<span className="sr-only">: {topic.label}</span>
                  </span>
                  <ChevronDown size={18} aria-hidden="true" />
                </summary>
                <TopicEditor
                  topic={topic}
                  actors={actors}
                  onChange={(change) => changeTopic(topic, change)}
                  onRemove={
                    DEFAULT_TOPICS.some((t) => t.id === topic.id)
                      ? undefined
                      : () => removeTopic(topic)
                  }
                />
              </details>
            </li>
          );
        })}
        {EXTRA_CRITERIA.map((c) => (
          <li key={c.id}>{topicSwitch(c.id, c.label, c.description)}</li>
        ))}
      </ul>

      {ruleProfile.activeCriteria.length === 0 && (
        <p className="banner" role="status">
          Kein Thema aktiv. Ohne Thema lautet die Antwort immer „Unklar“.
        </p>
      )}

      <form onSubmit={handleAddTopic}>
        <label htmlFor="new-topic" className="field-label">
          Eigenes Thema
        </label>
        <div className="input-row">
          <input
            id="new-topic"
            className="text-input"
            value={newTopic}
            maxLength={80}
            placeholder="z. B. Massentierhaltung"
            onChange={(e) => setNewTopic(e.target.value)}
          />
          <button type="submit" className="btn btn--primary" disabled={!newTopic.trim()}>
            <Plus size={18} aria-hidden="true" />
            Anlegen
          </button>
        </div>
      </form>

      <div>
        <label htmlFor="lookback-months-select" className="field-label">
          Rückschaufrist für Verstöße, Spenden und Unterstützung
        </label>
        <select
          id="lookback-months-select"
          className="text-input"
          value={String(ruleProfile.violationLookbackMonths)}
          onChange={(e) => handleLookbackChange(Number.parseInt(e.target.value, 10))}
        >
          <option value="12">1 Jahr</option>
          <option value="24">2 Jahre</option>
          <option value="36">3 Jahre</option>
          <option value="60">5 Jahre</option>
        </select>
      </div>

      <details className="fold">
        <summary>
          <span>Feinere Regeln</span>
          <ChevronDown size={20} aria-hidden="true" />
        </summary>
        <div className="fold-body">
          <section
            className="rule-group"
            aria-label="Persönliche Konzern- und Unternehmensausschlüsse"
          >
            <h2>Einzelne Firmen meiden</h2>
            <p className="muted" style={{ marginTop: 0 }}>
              Produkte dieser Firmen und ihrer belegten Töchter ergeben immer „Ja“.
            </p>

            {actors.length > 0 ? (
              <form onSubmit={handleAddExclusion} className="stack">
                <label
                  htmlFor="exclude-actor-select"
                  className="section-heading"
                  style={{ marginBottom: 0 }}
                >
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
                      {a.name}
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
              <ul className="plain-list" style={{ marginTop: '0.75rem' }}>
                {actorExclusions.map((dec) => (
                  <li key={dec.id} className="row-between">
                    <div>
                      <strong>{actorMap.get(dec.targetId)?.name ?? dec.targetId}</strong>
                      {dec.note && <div className="muted">{dec.note}</div>}
                    </div>
                    <button
                      type="button"
                      className="btn btn--sm"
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

          <section className="rule-group" aria-label="Persönliche Spenden-Ausschlussregeln">
            <h2>Spendenregeln</h2>
            <label className="check-row">
              <input
                type="checkbox"
                checked={ruleProfile.activeCriteria.includes(MAJOR_DONATIONS)}
                onChange={() => toggleCriterion(MAJOR_DONATIONS)}
              />
              Für „Nein“ auch eine Prüfung auf Großspenden über 35.000 € verlangen
            </label>
            <p className="muted" style={{ marginTop: 0 }}>
              Veröffentlichte Unternehmensspenden (Bundestag DIP) sind zunächst sachliche Hinweise.
              Hier legst du Empfänger, Mindestbetrag, Zeitraum und Rolle genauer fest als im Thema.
              Private Spenden zählen hier nicht. Ein reiner Großspenden-Check deckt nur
              Mindestbeträge über 35.000 € und den jeweils geprüften Zeitraum ab.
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
                  <span
                    className="muted"
                    style={{ display: 'block', fontSize: '0.8125rem', marginBottom: '0.25rem' }}
                  >
                    Rollen einschränken (leer = alle bestätigten Rollen):
                  </span>
                  <div className="chip-grid">
                    {SELECTABLE_ROLES.map((role) => {
                      const active = selectedRoles.includes(role);
                      return (
                        <button
                          key={role}
                          type="button"
                          className={`chip`}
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
              <ul className="plain-list" style={{ marginTop: '0.75rem' }}>
                {donationExclusions.map((dec) => {
                  const rule = dec.donationRule!;
                  const eur = (rule.minAmountCents / 100).toLocaleString('de-DE', {
                    maximumFractionDigits: 2,
                  });
                  return (
                    <li key={dec.id} className="row-between">
                      <div>
                        <strong>{rule.recipient}</strong> · ab {eur} € · letzte{' '}
                        {rule.lookbackMonths} Monate
                        {rule.roles && rule.roles.length > 0 && (
                          <div className="muted">
                            Rollen: {rule.roles.map((r) => formatRoleDe(r)).join(', ')}
                          </div>
                        )}
                        {dec.note && <div className="muted">{dec.note}</div>}
                      </div>
                      <button
                        type="button"
                        className="btn btn--sm"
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
            <section className="rule-group" aria-label="Eigene Produkteinschätzungen">
              <h2>Eigene Produkteinschätzungen ({productOverrides.length})</h2>
              <ul className="plain-list">
                {productOverrides.map((dec) => (
                  <li key={dec.id} className="row-between">
                    <div>
                      <strong className="mono">GTIN {dec.targetId}</strong> ·{' '}
                      <strong>
                        {dec.overrideStatus === 'clear'
                          ? 'Nein'
                          : dec.overrideStatus === 'unknown' || dec.overrideStatus === 'stale'
                            ? 'Unklar'
                            : 'Ja'}
                      </strong>
                      {dec.note && <div className="muted">{dec.note}</div>}
                    </div>
                    <button
                      type="button"
                      className="btn btn--sm"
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
      </details>
    </div>
  );
}

function TopicEditor({
  topic,
  actors,
  onChange,
  onRemove,
}: {
  topic: Topic;
  actors: Actor[];
  onChange: (change: Partial<Topic>) => void;
  onRemove?: () => void;
}) {
  const [recipient, setRecipient] = useState('');
  const actorMap = new Map(actors.map((a) => [a.id, a.name]));

  function addRecipient(e: React.FormEvent) {
    e.preventDefault();
    const name = recipient.trim();
    if (!name) return;
    const known = topic.donationRecipients.some((r) => r.toLowerCase() === name.toLowerCase());
    if (!known) onChange({ donationRecipients: [...topic.donationRecipients, name] });
    setRecipient('');
  }

  const chip = (key: string, label: string, remove: () => void) => (
    <li key={key}>
      {label}
      <button type="button" aria-label={`${label} entfernen`} onClick={remove}>
        <X size={16} aria-hidden="true" />
      </button>
    </li>
  );

  return (
    <div className="topic-editor">
      <form onSubmit={addRecipient}>
        <label htmlFor={`recipient-${topic.id}`} className="field-label">
          Spenden an diese Empfänger zählen
        </label>
        <ul className="chips">
          {topic.donationRecipients.map((name) =>
            chip(name, name, () =>
              onChange({ donationRecipients: topic.donationRecipients.filter((r) => r !== name) })
            )
          )}
        </ul>
        <div className="input-row">
          <input
            id={`recipient-${topic.id}`}
            className="text-input"
            value={recipient}
            maxLength={120}
            placeholder="Partei oder Organisation"
            onChange={(e) => setRecipient(e.target.value)}
          />
          <button type="submit" className="btn">
            Hinzufügen
          </button>
        </div>
      </form>

      <div>
        <label htmlFor={`actor-${topic.id}`} className="field-label">
          Diese Firmen zählen immer
        </label>
        <ul className="chips">
          {topic.actorIds.map((id) =>
            chip(id, actorMap.get(id) ?? id, () =>
              onChange({ actorIds: topic.actorIds.filter((a) => a !== id) })
            )
          )}
        </ul>
        <select
          id={`actor-${topic.id}`}
          className="text-input"
          value=""
          disabled={!actors.length}
          onChange={(e) => {
            if (e.target.value) onChange({ actorIds: [...topic.actorIds, e.target.value] });
          }}
        >
          <option value="">{actors.length ? 'Firma auswählen' : 'Erst Daten laden'}</option>
          {actors
            .filter((a) => !topic.actorIds.includes(a.id))
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
        </select>
      </div>

      {onRemove && (
        <button type="button" className="btn" onClick={onRemove}>
          <Trash2 size={18} aria-hidden="true" />
          Thema löschen
        </button>
      )}
    </div>
  );
}
