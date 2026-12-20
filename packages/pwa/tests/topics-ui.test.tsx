import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  DEFAULT_RULE_PROFILE,
  DEFAULT_TOPICS,
  type Actor,
  type RuleProfile,
} from '@impact-scan/shared';
import { DetailSheet } from '../src/components/DetailSheet.js';
import { RulesView } from '../src/components/RulesView.js';
import { ScannerView } from '../src/components/ScannerView.js';
import type { LocalScanEntry } from '../src/storage/db.js';

afterEach(cleanup);

function makeEntry(overrides: Partial<LocalScanEntry> = {}): LocalScanEntry {
  return {
    id: 'scan-1',
    gtin: '2000000000206',
    scannedAt: '2026-12-20T10:00:00Z',
    rawMark: null,
    readMethod: 'barcode_only',
    syncState: 'local_resolved',
    productName: 'Musterkeks',
    evaluation: {
      gtin: '2000000000206',
      productName: 'Musterkeks',
      automaticStatus: 'unknown',
      effectiveStatus: 'avoid',
      isPersonalOverride: true,
      personalOverrideNote: 'Will ich nicht kaufen',
      primaryReason: 'Persönliche Einschätzung.',
      hits: [],
      infoNotes: [],
      gaps: [],
      involvedActors: [],
      evidenceIds: [],
      checkedScope: ['topic:petro'],
      earliestExpiry: null,
      stalePriorStatus: null,
      staleLastCheckedAt: null,
      needsOvalHint: false,
      ruleVersion: DEFAULT_RULE_PROFILE.ruleVersion,
      evaluatedAt: '2026-12-20T10:00:00Z',
    },
    evidence: [],
    catalogLookupStatus: 'local_hit',
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    updatedAt: '2026-12-20T10:00:00Z',
    ...overrides,
  };
}

describe('Topics, ScannerView and DetailSheet UI regressions', () => {
  it('DetailSheet renders a personal override note only once when there are no automatic hits', () => {
    render(
      <DetailSheet
        entry={makeEntry()}
        topics={DEFAULT_TOPICS}
        existingOverride={{
          id: 'override-product-2000000000206',
          targetType: 'product',
          targetId: '2000000000206',
          decisionKind: 'override_status',
          overrideStatus: 'avoid',
          donationRule: null,
          note: 'Will ich nicht kaufen',
          createdAt: '2026-12-20T10:00:00Z',
          updatedAt: '2026-12-20T10:00:00Z',
        }}
        onClose={vi.fn()}
        onConfirmPackMark={vi.fn(async () => {})}
        onUploadLabelPhoto={vi.fn(async () => {})}
        onDismissOcr={vi.fn(async () => {})}
        onSaveOverride={vi.fn(async () => {})}
        onRemoveOverride={vi.fn(async () => {})}
      />
    );

    expect(screen.getAllByText(/Will ich nicht kaufen/)).toHaveLength(1);
  });

  it('ScannerView hides the previous answer while a new lookup is running', () => {
    const latestScan = makeEntry();
    const { rerender } = render(
      <ScannerView
        latestScan={latestScan}
        checkingGtin={null}
        topics={DEFAULT_TOPICS}
        activeCriteria={DEFAULT_RULE_PROFILE.activeCriteria}
        onScanGtin={vi.fn(async () => {})}
        onOpenDetail={vi.fn()}
      />
    );

    expect(screen.getByText('Musterkeks')).toBeTruthy();

    rerender(
      <ScannerView
        latestScan={latestScan}
        checkingGtin="4008452027589"
        topics={DEFAULT_TOPICS}
        activeCriteria={DEFAULT_RULE_PROFILE.activeCriteria}
        onScanGtin={vi.fn(async () => {})}
        onOpenDetail={vi.fn()}
      />
    );

    expect(screen.getByText('Wird geprüft')).toBeTruthy();
    expect(screen.queryByText('Musterkeks')).toBeNull();
    expect(screen.getByText('Produkt 4008452027589')).toBeTruthy();
  });

  it('RulesView creates, edits, toggles and deletes custom topics while protecting default topics', () => {
    const actors: Actor[] = [
      {
        id: 'actor-1',
        kind: 'legal_entity',
        name: 'Beispiel AG',
        legalForm: 'AG',
        seat: 'Berlin',
        companySize: 'large',
        externalIds: {},
        aliases: [],
      },
    ];

    let latestProfile: RuleProfile = DEFAULT_RULE_PROFILE;
    function Harness() {
      const [profile, setProfile] = useState<RuleProfile>(DEFAULT_RULE_PROFILE);
      return (
        <RulesView
          ruleProfile={profile}
          actors={actors}
          decisions={[]}
          onChangeRuleProfile={async (next) => {
            latestProfile = next;
            setProfile(next);
          }}
          onAddActorExclusion={vi.fn(async () => {})}
          onRemoveDecision={vi.fn(async () => {})}
        />
      );
    }

    render(<Harness />);

    // Default topics cannot be deleted
    expect(screen.queryByRole('button', { name: /Thema löschen/i })).toBeNull();

    // Toggle a default topic off
    const petroSwitch = screen.getByRole('switch', { name: /Petrokonzerne/i });
    fireEvent.click(petroSwitch);
    expect(latestProfile.activeCriteria).not.toContain('topic:petro');

    // Create a custom topic
    fireEvent.change(screen.getByLabelText('Eigenes Thema'), {
      target: { value: 'Massentierhaltung' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Anlegen/i }));

    const created = latestProfile.topics.find((t) => t.label === 'Massentierhaltung');
    expect(created).toBeTruthy();
    expect(latestProfile.activeCriteria).toContain(`topic:${created!.id}`);

    // Add a donation recipient and a company to the newly opened custom topic
    const recipientInput = document.getElementById(`recipient-${created!.id}`) as HTMLInputElement;
    fireEvent.change(recipientInput, { target: { value: 'Lobbyverband X' } });
    fireEvent.submit(recipientInput.closest('form')!);
    expect(latestProfile.topics.find((t) => t.id === created!.id)?.donationRecipients).toEqual([
      'Lobbyverband X',
    ]);

    const actorSelect = document.getElementById(`actor-${created!.id}`) as HTMLSelectElement;
    fireEvent.change(actorSelect, { target: { value: 'actor-1' } });
    expect(latestProfile.topics.find((t) => t.id === created!.id)?.actorIds).toEqual(['actor-1']);

    // Delete the custom topic
    fireEvent.click(screen.getByRole('button', { name: /Thema löschen/i }));
    expect(latestProfile.topics.some((t) => t.id === created!.id)).toBe(false);
    expect(latestProfile.activeCriteria).not.toContain(`topic:${created!.id}`);
  });
});
