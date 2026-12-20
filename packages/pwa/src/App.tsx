import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Database,
  History,
  ScanBarcode,
  ShieldAlert,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  DEFAULT_RULE_PROFILE,
  type EvaluationStatus,
  type PersonalDecision,
  type RuleProfile,
  type SnapshotPayload,
} from '@impact-scan/shared';
import { DataSyncView } from './components/DataSyncView.js';
import { DetailSheet } from './components/DetailSheet.js';
import { HistoryView } from './components/HistoryView.js';
import { RulesView } from './components/RulesView.js';
import { ScannerView } from './components/ScannerView.js';
import { ImpactScanApiClient } from './services/api.js';
import {
  performScan,
  reevaluateHistoryLocally,
  runFullSync,
} from './services/syncManager.js';
import {
  clearAllLocalData,
  deleteLocalDecision,
  getActiveSnapshot,
  getLastSyncAt,
  getRuleProfile,
  listLocalDecisions,
  listScanHistory,
  saveLocalDecision,
  saveRuleProfile,
  type LocalScanEntry,
} from './storage/db.js';

type TabId = 'scan' | 'history' | 'rules' | 'data';

export function App() {
  const apiClient = useMemo(() => new ImpactScanApiClient(), []);

  const [tab, setTab] = useState<TabId>('scan');
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<SnapshotPayload | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [history, setHistory] = useState<LocalScanEntry[]>([]);
  const [decisions, setDecisions] = useState<PersonalDecision[]>([]);
  const [ruleProfile, setRuleProfile] = useState<RuleProfile>(DEFAULT_RULE_PROFILE);
  const [latestScanId, setLatestScanId] = useState<string | null>(null);
  const [detailEntryId, setDetailEntryId] = useState<string | null>(null);

  const refreshLocalState = useCallback(async () => {
    const [snap, syncAt, hist, decs, prof] = await Promise.all([
      getActiveSnapshot(),
      getLastSyncAt(),
      listScanHistory(),
      listLocalDecisions(),
      getRuleProfile(),
    ]);
    setSnapshot(snap);
    setLastSyncAt(syncAt);
    setHistory(hist);
    setDecisions(decs);
    setRuleProfile(prof);
  }, []);

  const triggerSync = useCallback(
    async (forceRetry = false) => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      setIsSyncing(true);
      try {
        const report = await runFullSync({ apiClient, forceRetry });
        setAuthRequired(report.authRequired);
        setBannerError(report.errorMessage);
        await refreshLocalState();
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : 'Abgleich fehlgeschlagen.');
      } finally {
        setIsSyncing(false);
      }
    },
    [apiClient, refreshLocalState]
  );

  // Initial local load + startup sync + online/visibility resumption listeners
  useEffect(() => {
    void refreshLocalState().then(() => {
      if (typeof navigator === 'undefined' || navigator.onLine) {
        void triggerSync(false);
      }
    });

    const onOnline = () => {
      setIsOnline(true);
      void triggerSync(false);
    };
    const onOffline = () => {
      setIsOnline(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void triggerSync(false);
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refreshLocalState, triggerSync]);

  const handleScanGtin = useCallback(
    async (gtin: string, rawMark?: string | null) => {
      try {
        setBannerError(null);
        const res = await performScan({
          gtin,
          rawMark: rawMark ?? null,
          apiClient,
          isOnline,
        });
        setAuthRequired(res.authRequired);
        setLatestScanId(res.entry.id);
        await refreshLocalState();
      } catch (err) {
        setBannerError(
          err instanceof Error ? err.message : 'Speichern fehlgeschlagen.'
        );
      }
    },
    [apiClient, isOnline, refreshLocalState]
  );

  const handleSubmitMark = useCallback(
    async (gtin: string, rawMark: string) => {
      await handleScanGtin(gtin, rawMark);
    },
    [handleScanGtin]
  );

  const handleSaveOverride = useCallback(
    async (gtin: string, status: EvaluationStatus, note: string) => {
      const nowIso = new Date().toISOString();
      const id = `override-product-${gtin}`;
      const decision: PersonalDecision = {
        id,
        targetType: 'product',
        targetId: gtin,
        decisionKind: 'override_status',
        overrideStatus: status,
        donationRule: null,
        note: note || null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await saveLocalDecision(decision);
      await reevaluateHistoryLocally();
      await refreshLocalState();

      if (isOnline) {
        try {
          await apiClient.upsertDecision(id, {
            targetType: 'product',
            targetId: gtin,
            decisionKind: 'override_status',
            overrideStatus: status,
            note: note || null,
          });
        } catch {
          // Local override remains active even if server sync fails
        }
      }
    },
    [apiClient, isOnline, refreshLocalState]
  );

  const handleAddActorExclusion = useCallback(
    async (actorId: string, note: string) => {
      const nowIso = new Date().toISOString();
      const id = `exclude-actor-${actorId}`;
      const decision: PersonalDecision = {
        id,
        targetType: 'actor',
        targetId: actorId,
        decisionKind: 'exclusion_actor',
        overrideStatus: null,
        donationRule: null,
        note: note || null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await saveLocalDecision(decision);
      await reevaluateHistoryLocally();
      await refreshLocalState();

      if (isOnline) {
        try {
          await apiClient.upsertDecision(id, {
            targetType: 'actor',
            targetId: actorId,
            decisionKind: 'exclusion_actor',
            note: note || null,
          });
        } catch {
          // Saved locally
        }
      }
    },
    [apiClient, isOnline, refreshLocalState]
  );

  const handleRemoveDecision = useCallback(
    async (decisionId: string) => {
      await deleteLocalDecision(decisionId);
      await reevaluateHistoryLocally();
      await refreshLocalState();

      if (isOnline) {
        try {
          await apiClient.deleteDecision(decisionId);
        } catch {
          // Removed locally
        }
      }
    },
    [apiClient, isOnline, refreshLocalState]
  );

  const handleChangeRuleProfile = useCallback(
    async (next: RuleProfile) => {
      await saveRuleProfile(next);
      await reevaluateHistoryLocally();
      await refreshLocalState();
    },
    [refreshLocalState]
  );

  const handleClearDevice = useCallback(async () => {
    await clearAllLocalData();
    setLatestScanId(null);
    setDetailEntryId(null);
    setBannerError(null);
    setAuthRequired(false);
    await refreshLocalState();
  }, [refreshLocalState]);

  const pendingCount = history.filter(
    (h) =>
      h.syncState === 'pending_upload' ||
      h.syncState === 'retry_scheduled' ||
      h.syncState === 'auth_required' ||
      h.syncState === 'syncing'
  ).length;

  const latestScan =
    (latestScanId ? history.find((h) => h.id === latestScanId) : null) ?? history[0] ?? null;

  const detailEntry = detailEntryId ? history.find((h) => h.id === detailEntryId) ?? null : null;
  const detailOverride = detailEntry
    ? decisions.find(
        (d) =>
          d.decisionKind === 'override_status' &&
          d.targetType === 'product' &&
          d.targetId === detailEntry.gtin
      ) ?? null
    : null;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-brand">
          <ScanBarcode size={20} aria-hidden="true" />
          <h1 className="app-title">impact-scan</h1>
        </div>
        <div className="header-pills">
          <span className={`pill ${isOnline ? 'pill--online' : 'pill--offline'}`}>
            {isOnline ? <Wifi size={13} aria-hidden="true" /> : <WifiOff size={13} aria-hidden="true" />}
            {isOnline ? 'Online' : 'Offline'}
          </span>
          {snapshot && (
            <span className="pill" title={`Stand: ${snapshot.meta.version}`}>
              {snapshot.meta.counts.products} Prod.
            </span>
          )}
        </div>
      </header>

      <main className="app-main">
        {authRequired && (
          <div className="banner banner--warn" role="alert">
            <div>
              <strong>Anmeldung abgelaufen.</strong> Offene Scans bleiben auf diesem Gerät
              gespeichert und werden nach erneuter Anmeldung fortgesetzt.
            </div>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => window.location.reload()}
            >
              Anmelden
            </button>
          </div>
        )}

        {bannerError && !authRequired && (
          <div className="banner banner--error" role="alert">
            <span>{bannerError}</span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setBannerError(null)}
            >
              OK
            </button>
          </div>
        )}

        {tab === 'scan' && (
          <ScannerView
            latestScan={latestScan}
            onScanGtin={handleScanGtin}
            onOpenDetail={(entry) => setDetailEntryId(entry.id)}
          />
        )}

        {tab === 'history' && (
          <HistoryView
            entries={history}
            isOnline={isOnline}
            isSyncing={isSyncing}
            onSyncNow={() => triggerSync(true)}
            onSelectEntry={(entry) => setDetailEntryId(entry.id)}
          />
        )}

        {tab === 'rules' && (
          <RulesView
            ruleProfile={ruleProfile}
            actors={snapshot?.data.actors ?? []}
            decisions={decisions}
            onChangeRuleProfile={handleChangeRuleProfile}
            onAddActorExclusion={handleAddActorExclusion}
            onRemoveDecision={handleRemoveDecision}
          />
        )}

        {tab === 'data' && (
          <DataSyncView
            snapshot={snapshot}
            lastSyncAt={lastSyncAt}
            isOnline={isOnline}
            isSyncing={isSyncing}
            pendingCount={pendingCount}
            lastError={bannerError}
            onSyncNow={() => triggerSync(true)}
            onClearDevice={handleClearDevice}
          />
        )}
      </main>

      {detailEntry && (
        <DetailSheet
          entry={detailEntry}
          existingOverride={detailOverride}
          onClose={() => setDetailEntryId(null)}
          onSubmitMark={async (gtin, rawMark) => {
            await handleSubmitMark(gtin, rawMark);
            // Point detail sheet at newest entry for this gtin
            const latest = (await listScanHistory()).find((h) => h.gtin === gtin);
            if (latest) setDetailEntryId(latest.id);
          }}
          onSaveOverride={handleSaveOverride}
          onRemoveOverride={handleRemoveDecision}
        />
      )}

      <nav className="bottom-nav" aria-label="Hauptnavigation">
        <div className="bottom-nav-inner">
          <button
            type="button"
            className="nav-btn"
            aria-current={tab === 'scan' ? 'page' : undefined}
            onClick={() => setTab('scan')}
          >
            <ScanBarcode size={20} aria-hidden="true" />
            <span>Scannen</span>
          </button>
          <button
            type="button"
            className="nav-btn"
            aria-current={tab === 'history' ? 'page' : undefined}
            onClick={() => setTab('history')}
          >
            <History size={20} aria-hidden="true" />
            <span>Verlauf</span>
            {pendingCount > 0 && (
              <span className="nav-badge" aria-label={`${pendingCount} offene Aufträge`}>
                {pendingCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className="nav-btn"
            aria-current={tab === 'rules' ? 'page' : undefined}
            onClick={() => setTab('rules')}
          >
            <ShieldAlert size={20} aria-hidden="true" />
            <span>Regeln</span>
          </button>
          <button
            type="button"
            className="nav-btn"
            aria-current={tab === 'data' ? 'page' : undefined}
            onClick={() => setTab('data')}
          >
            <Database size={20} aria-hidden="true" />
            <span>Daten</span>
          </button>
        </div>
      </nav>
    </div>
  );
}
