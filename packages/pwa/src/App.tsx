import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Database, History, ListChecks, ScanBarcode, WifiOff } from 'lucide-react';
import {
  DEFAULT_RULE_PROFILE,
  type AiUsageSummary,
  type DonationExclusionRule,
  type EvaluationStatus,
  type PendingReviewItem,
  type PersonalDecision,
  type RuleProfile,
  type SnapshotPayload,
  type StatementReviewRequest,
  type User,
} from '@impact-scan/shared';
import { DataSyncView } from './components/DataSyncView.js';
import { DetailSheet } from './components/DetailSheet.js';
import { HistoryView } from './components/HistoryView.js';
import { LoginForm } from './components/LoginForm.js';
import { RulesView } from './components/RulesView.js';
import { ScannerView } from './components/ScannerView.js';
import { syncDecisions } from './services/decisionSync.js';
import { AccessExpiredError, ImpactScanApiClient } from './services/api.js';
import {
  confirmPackMarkForScan,
  dismissOcrProposalForScan,
  performScan,
  reevaluateHistoryLocally,
  runFullSync,
  submitLabelPhotoForScan,
  syncSnapshotFromServer,
} from './services/syncManager.js';
import {
  claimDevice,
  clearAllLocalData,
  DeviceOwnerChangedError,
  getDeviceUserId,
  hasPendingWork,
  deleteLocalDecision,
  getActiveSnapshot,
  getLastSyncAt,
  getRuleProfile,
  listLocalDecisions,
  listScanHistory,
  onOwnerChange,
  saveLocalDecision,
  saveRuleProfile,
  type LocalScanEntry,
} from './storage/db.js';

type TabId = 'scan' | 'history' | 'rules' | 'data';

export function App() {
  const [tab, setTab] = useState<TabId>('scan');
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const apiClient = useMemo(
    () => new ImpactScanApiClient({ onLoginRequired: () => setAuthRequired(true) }),
    []
  );
  const [bannerError, setBannerError] = useState<string | null>(null);

  // The person whose data is on screen. Writes use this state, not the ref: a click belongs to
  // what was rendered, even if newer data has just been loaded.
  const [owner, setOwner] = useState<string | null>(null);
  const loadedOwner = useRef<string | null>(null);
  const isAdmin = !authRequired && user?.role === 'admin' && user.id === owner;

  const [snapshot, setSnapshot] = useState<SnapshotPayload | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [history, setHistory] = useState<LocalScanEntry[]>([]);
  const [decisions, setDecisions] = useState<PersonalDecision[]>([]);
  const [ruleProfile, setRuleProfile] = useState<RuleProfile>(DEFAULT_RULE_PROFILE);
  const coverageOptions = useMemo(
    () => ({ ruleProfile, personalDecisions: decisions }),
    [ruleProfile, decisions]
  );
  const [aiUsage, setAiUsage] = useState<AiUsageSummary | null>(null);
  const [pendingReviews, setPendingReviews] = useState<PendingReviewItem[]>([]);
  const [latestScanId, setLatestScanId] = useState<string | null>(null);
  const [checkingGtin, setCheckingGtin] = useState<string | null>(null);
  const scanCounter = useRef(0);
  const profileQueue = useRef(Promise.resolve());
  const profileVersion = useRef(0);
  // Reset form drafts and camera input along with the data in IndexedDB.
  const [deviceReset, setDeviceReset] = useState(0);
  const [detailEntryId, setDetailEntryId] = useState<string | null>(null);

  const resetView = useCallback(() => {
    setDeviceReset((value) => value + 1);
    scanCounter.current++;
    setCheckingGtin(null);
    setLatestScanId(null);
    setDetailEntryId(null);
    setBannerError(null);
  }, []);

  const refreshLocalState = useCallback(async () => {
    const read = () =>
      Promise.all([
        getDeviceUserId(),
        getActiveSnapshot(),
        getLastSyncAt(),
        listScanHistory(),
        listLocalDecisions(),
        getRuleProfile(),
      ]);
    let state = await read();
    // Never show one person's data under another's name if the person changes between the reads.
    while (state[0] !== (await getDeviceUserId())) state = await read();
    const [nextOwner, snap, syncAt, hist, decs, prof] = state;
    // Data without an owner stays on screen when its first login claims it.
    if (loadedOwner.current && loadedOwner.current !== nextOwner) {
      resetView();
      setBannerError(
        'Die Daten auf diesem Gerät wurden in einem anderen Tab gelöscht oder gehören jetzt einer anderen Person.'
      );
    }
    loadedOwner.current = nextOwner;
    setOwner(nextOwner);
    setSnapshot(snap);
    setLastSyncAt(syncAt);
    setHistory(hist);
    setDecisions(decs);
    setRuleProfile(prof);
  }, [resetView]);

  useEffect(
    () => onOwnerChange(() => void refreshLocalState().catch(() => {})),
    [refreshLocalState]
  );

  const triggerSync = useCallback(
    async (forceRetry = false) => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      setIsSyncing(true);
      try {
        const report = await runFullSync({ apiClient, forceRetry });
        // An unreachable server says nothing about the login. Keep the form and typed code.
        if (report.authRequired || report.user) {
          setAuthRequired(report.authRequired);
          setUser(report.user);
        }
        setBannerError(report.errorMessage);
        if (!report.authRequired) {
          apiClient
            .getAiUsage()
            .then(setAiUsage)
            .catch(() => {});
        }
        if (report.user?.role === 'admin') {
          apiClient
            .listPendingReviews()
            .then(setPendingReviews)
            .catch(() => {});
        }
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
    let cancelled = false;
    async function initialize() {
      await refreshLocalState();
      if (!cancelled && (typeof navigator === 'undefined' || navigator.onLine)) {
        await triggerSync(false);
      }
    }
    void initialize();

    const onOnline = () => {
      setIsOnline(true);
      void triggerSync(false);
    };
    const onOffline = () => {
      setIsOnline(false);
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      // A suspended tab may have missed the switch. Refresh local data even without a network.
      void refreshLocalState().catch(() => {});
      if (navigator.onLine) void triggerSync(false);
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refreshLocalState, triggerSync]);

  const handleScanGtin = useCallback(
    async (gtin: string, rawMark?: string | null) => {
      // A slow lookup must not leave the previous answer standing, nor replace a newer scan.
      const scanNo = ++scanCounter.current;
      setCheckingGtin(gtin);
      try {
        setBannerError(null);
        const res = await performScan({
          gtin,
          rawMark: rawMark ?? null,
          owner,
          apiClient,
          isOnline,
          onPreview: (entry) => {
            // On failure the regular refresh below reports the error.
            refreshLocalState()
              .then(() => {
                if (scanNo !== scanCounter.current) return;
                setLatestScanId(entry.id);
                setCheckingGtin(null);
              })
              .catch(() => {});
          },
        });
        if (res.authRequired) setAuthRequired(true);
        await refreshLocalState();
        if (scanNo === scanCounter.current) setLatestScanId(res.entry.id);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : 'Speichern fehlgeschlagen.');
        if (scanNo === scanCounter.current) setLatestScanId(null);
      } finally {
        if (scanNo === scanCounter.current) setCheckingGtin(null);
      }
    },
    [apiClient, isOnline, owner, refreshLocalState]
  );

  const handleConfirmPackMark = useCallback(
    async (
      scanId: string,
      rawMark: string,
      readMethod: 'ocr' | 'manual_mark',
      ocrRequestId: string | null
    ) => {
      try {
        setBannerError(null);
        const res = await confirmPackMarkForScan({
          scanId,
          rawMark,
          readMethod,
          ocrRequestId,
          apiClient,
          isOnline,
        });
        if (res.authRequired) setAuthRequired(true);
        if (isOnline && !res.authRequired) {
          apiClient
            .getAiUsage()
            .then(setAiUsage)
            .catch(() => {});
        }
        await refreshLocalState();
      } catch (err) {
        setBannerError(
          err instanceof Error ? err.message : 'Kennzeichen konnte nicht gespeichert werden.'
        );
        throw err;
      }
    },
    [apiClient, isOnline, refreshLocalState]
  );

  const handleUploadLabelPhoto = useCallback(
    async (scanId: string, imageBlob: Blob) => {
      try {
        setBannerError(null);
        const res = await submitLabelPhotoForScan({
          scanId,
          imageBlob,
          apiClient,
          isOnline,
        });
        if (res.authRequired) setAuthRequired(true);
        if (isOnline && !res.authRequired) {
          apiClient
            .getAiUsage()
            .then(setAiUsage)
            .catch(() => {});
        }
        await refreshLocalState();
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : 'Speichern fehlgeschlagen.');
        throw err;
      }
    },
    [apiClient, isOnline, refreshLocalState]
  );

  const handleDismissOcr = useCallback(
    async (scanId: string) => {
      await dismissOcrProposalForScan({ scanId });
      await refreshLocalState();
    },
    [refreshLocalState]
  );

  const refreshDecisions = useCallback(async () => {
    await reevaluateHistoryLocally();
    await refreshLocalState();
    if (!isOnline) return;
    try {
      await syncDecisions(apiClient);
      await reevaluateHistoryLocally();
      await refreshLocalState();
    } catch (err) {
      if (err instanceof AccessExpiredError) setAuthRequired(true);
      else setBannerError('Regel lokal gespeichert. Abgleich wird später wiederholt.');
    }
  }, [apiClient, isOnline, refreshLocalState]);

  const changeDecisions = useCallback(
    async (write: Promise<void>) => {
      try {
        await write;
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : 'Speichern fehlgeschlagen.');
        return;
      }
      await refreshDecisions();
    },
    [refreshDecisions]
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
      await changeDecisions(saveLocalDecision(decision, owner));
    },
    [changeDecisions, owner]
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
      await changeDecisions(saveLocalDecision(decision, owner));
    },
    [changeDecisions, owner]
  );

  const handleAddDonationExclusion = useCallback(
    async (rule: Omit<DonationExclusionRule, 'id'>, note: string) => {
      const nowIso = new Date().toISOString();
      const id = `exclude-donation-${crypto.randomUUID().slice(0, 12)}`;
      const decision: PersonalDecision = {
        id,
        targetType: 'rule',
        targetId: id,
        decisionKind: 'exclusion_donation',
        overrideStatus: null,
        donationRule: { ...rule, id },
        note: note || null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await changeDecisions(saveLocalDecision(decision, owner));
    },
    [changeDecisions, owner]
  );

  const handleReviewStatement = useCallback(
    async (req: StatementReviewRequest) => {
      try {
        setBannerError(null);
        await apiClient.reviewStatement(req);
        await triggerSync(false);
      } catch (err) {
        if (err instanceof AccessExpiredError) {
          setAuthRequired(true);
        } else {
          setBannerError(err instanceof Error ? err.message : 'Prüfungsaktion fehlgeschlagen.');
        }
      }
    },
    [apiClient, triggerSync]
  );

  const handleResearchProduct = useCallback(
    async (gtin: string, forceRefresh = true): Promise<string> => {
      try {
        setBannerError(null);
        const res = await apiClient.researchProduct(gtin, forceRefresh);
        await syncSnapshotFromServer(apiClient);
        await reevaluateHistoryLocally();
        apiClient
          .getAiUsage()
          .then(setAiUsage)
          .catch(() => {});
        await refreshLocalState();
        return res.research.message;
      } catch (err) {
        if (err instanceof AccessExpiredError) {
          setAuthRequired(true);
          throw err;
        }
        const msg = err instanceof Error ? err.message : 'Recherche fehlgeschlagen.';
        setBannerError(msg);
        throw err;
      }
    },
    [apiClient, refreshLocalState]
  );

  const handleRemoveDecision = useCallback(
    async (decisionId: string) => {
      await changeDecisions(deleteLocalDecision(decisionId, owner));
    },
    [changeDecisions, owner]
  );

  const handleChangeRuleProfile = useCallback(
    async (next: RuleProfile) => {
      const version = ++profileVersion.current;
      setRuleProfile(next);
      const task = profileQueue.current.then(async () => {
        await saveRuleProfile(next, owner);
        if (version !== profileVersion.current) return;
        await reevaluateHistoryLocally();
        if (version === profileVersion.current) await refreshLocalState();
      });
      profileQueue.current = task.catch((err) =>
        setBannerError(err instanceof Error ? err.message : 'Speichern fehlgeschlagen.')
      );
      await profileQueue.current;
    },
    [owner, refreshLocalState]
  );

  const clearDevice = useCallback(
    async (expectedOwner: string | null, nextUserId: string | null) => {
      await clearAllLocalData(expectedOwner, nextUserId);
      loadedOwner.current = nextUserId;
      resetView();
      await refreshLocalState();
    },
    [refreshLocalState, resetView]
  );

  const handleClearDevice = useCallback(async () => {
    try {
      // Clearing the content is not a logout. Keep subsequent offline edits tied to this person.
      await clearDevice(owner, owner);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Löschen fehlgeschlagen.');
    }
  }, [clearDevice, owner]);

  /**
   * Returns null after signing in. If the device holds data of another person, returns that person.
   * To delete the data, the user confirms and this is called again with the person as `replaceOwner`.
   */
  const handleLogin = useCallback(
    async (code: string, replaceOwner: string | null): Promise<string | null> => {
      let deviceUserId = await getDeviceUserId();
      let login = await apiClient.login({ code, deviceUserId });
      if (!login.signedIn) {
        if (deviceUserId !== replaceOwner) return deviceUserId;
        // Clear first: the new login must never meet the old data, even if this is interrupted.
        try {
          await clearDevice(replaceOwner, login.user.id);
        } catch (err) {
          if (!(err instanceof DeviceOwnerChangedError)) throw err;
        }
        // Another tab may have changed the person before or after the deletion.
        deviceUserId = await getDeviceUserId();
        login = await apiClient.login({ code, deviceUserId });
        if (!login.signedIn) return deviceUserId;
      }
      if (!(await claimDevice(login.user.id))) {
        throw new AccessExpiredError(
          'Die Person auf diesem Gerät hat gewechselt. Bitte erneut anmelden.'
        );
      }
      setUser(login.user);
      setAuthRequired(false);
      await triggerSync(false);
      return null;
    },
    [apiClient, clearDevice, triggerSync]
  );

  const pendingCount = history.filter(hasPendingWork).length;

  // Only this session's scan: an old answer on start could be mistaken for the product in hand.
  const latestScan = history.find((h) => h.id === latestScanId) ?? null;

  const detailEntry = detailEntryId ? (history.find((h) => h.id === detailEntryId) ?? null) : null;
  const detailOverride = detailEntry
    ? (decisions.find(
        (d) =>
          d.decisionKind === 'override_status' &&
          d.targetType === 'product' &&
          d.targetId === detailEntry.gtin
      ) ?? null)
    : null;

  return (
    <div className={`app-shell app-shell--${tab}`}>
      <main className="app-main" inert={detailEntry !== null}>
        {!isOnline && (
          <p className="offline" role="status">
            <WifiOff size={16} aria-hidden="true" />
            Kein Netz. Gespeicherte Produkte werden trotzdem geprüft.
          </p>
        )}
        {authRequired && <LoginForm login={handleLogin} online={isOnline} />}

        {bannerError && !authRequired && (
          <div className="banner" role="alert">
            <span>{bannerError}</span>
            <button type="button" className="btn btn--sm" onClick={() => setBannerError(null)}>
              OK
            </button>
          </div>
        )}

        {tab === 'scan' && (
          <ScannerView
            key={deviceReset}
            latestScan={latestScan}
            checkingGtin={checkingGtin}
            paused={detailEntry !== null}
            topics={ruleProfile.topics}
            activeCriteria={ruleProfile.activeCriteria}
            onScanGtin={handleScanGtin}
            onOpenDetail={(entry) => setDetailEntryId(entry.id)}
          />
        )}

        {tab === 'history' && (
          <HistoryView
            key={deviceReset}
            entries={history}
            topics={ruleProfile.topics}
            isOnline={isOnline}
            isSyncing={isSyncing}
            onSyncNow={() => triggerSync(true)}
            onSelectEntry={(entry) => setDetailEntryId(entry.id)}
          />
        )}

        {tab === 'rules' && (
          <RulesView
            key={deviceReset}
            ruleProfile={ruleProfile}
            actors={snapshot?.data.actors ?? []}
            events={snapshot?.data.events}
            decisions={decisions}
            onChangeRuleProfile={handleChangeRuleProfile}
            onAddActorExclusion={handleAddActorExclusion}
            onAddDonationExclusion={handleAddDonationExclusion}
            onRemoveDecision={handleRemoveDecision}
          />
        )}

        {tab === 'data' && (
          <DataSyncView
            key={deviceReset}
            coverageOptions={coverageOptions}
            snapshot={snapshot}
            lastSyncAt={lastSyncAt}
            isOnline={isOnline}
            isSyncing={isSyncing}
            pendingCount={pendingCount}
            lastError={bannerError}
            aiUsage={aiUsage}
            pendingReviews={isAdmin ? pendingReviews : []}
            onSyncNow={() => triggerSync(true)}
            onImportOwnership={
              isAdmin
                ? async (report) => {
                    await apiClient.importOwnership(report);
                    await triggerSync(false);
                  }
                : undefined
            }
            onReviewStatement={handleReviewStatement}
            onClearDevice={handleClearDevice}
          />
        )}
      </main>

      {detailEntry && (
        <DetailSheet
          coverageOptions={coverageOptions}
          key={detailEntry.id}
          entry={detailEntry}
          topics={ruleProfile.topics}
          snapshotData={snapshot?.data ?? null}
          existingOverride={detailOverride}
          isOnline={isOnline}
          onClose={() => setDetailEntryId(null)}
          onConfirmPackMark={handleConfirmPackMark}
          onUploadLabelPhoto={handleUploadLabelPhoto}
          onDismissOcr={handleDismissOcr}
          onSaveOverride={handleSaveOverride}
          onRemoveOverride={handleRemoveDecision}
          onSaveProduct={async (gtin, product) => {
            await apiClient.saveProduct(gtin, product);
            await syncSnapshotFromServer(apiClient);
            await reevaluateHistoryLocally();
            await refreshLocalState();
          }}
          onResearchProduct={handleResearchProduct}
        />
      )}

      <nav className="bottom-nav" aria-label="Hauptnavigation" inert={detailEntry !== null}>
        <div className="bottom-nav-inner">
          <button
            type="button"
            className="nav-btn"
            aria-current={tab === 'scan' ? 'page' : undefined}
            onClick={() => setTab('scan')}
          >
            <ScanBarcode size={24} aria-hidden="true" />
            <span>Scannen</span>
          </button>
          <button
            type="button"
            className="nav-btn"
            aria-current={tab === 'history' ? 'page' : undefined}
            onClick={() => setTab('history')}
          >
            <History size={24} aria-hidden="true" />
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
            <ListChecks size={24} aria-hidden="true" />
            <span>Themen</span>
          </button>
          <button
            type="button"
            className="nav-btn"
            aria-current={tab === 'data' ? 'page' : undefined}
            onClick={() => setTab('data')}
          >
            <Database size={24} aria-hidden="true" />
            <span>Daten</span>
          </button>
        </div>
      </nav>
    </div>
  );
}
