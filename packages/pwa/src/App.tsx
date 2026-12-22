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
  getDeviceUserId,
  hasPendingWork,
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
  const isAdmin = !authRequired && user?.role === 'admin';
  const [bannerError, setBannerError] = useState<string | null>(null);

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
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void triggerSync(false);
      }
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
    [apiClient, isOnline, refreshLocalState]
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
      await refreshDecisions();
    },
    [refreshDecisions]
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
      await refreshDecisions();
    },
    [refreshDecisions]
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
      await saveLocalDecision(decision);
      await refreshDecisions();
    },
    [refreshDecisions]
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
      await deleteLocalDecision(decisionId);
      await refreshDecisions();
    },
    [refreshDecisions]
  );

  const handleChangeRuleProfile = useCallback(
    async (next: RuleProfile) => {
      const version = ++profileVersion.current;
      setRuleProfile(next);
      const task = profileQueue.current.then(async () => {
        await saveRuleProfile(next);
        if (version !== profileVersion.current) return;
        await reevaluateHistoryLocally();
        if (version === profileVersion.current) await refreshLocalState();
      });
      profileQueue.current = task.catch(() => {});
      await task;
    },
    [refreshLocalState]
  );

  const handleClearDevice = useCallback(
    async (nextUserId?: string) => {
      await clearAllLocalData(nextUserId);
      setDeviceReset((value) => value + 1);
      setLatestScanId(null);
      setDetailEntryId(null);
      setBannerError(null);
      await refreshLocalState();
    },
    [refreshLocalState]
  );

  /** Returns false if the device holds data of another person and `replacePerson` is not set. */
  const handleLogin = useCallback(
    async (code: string, replacePerson: boolean): Promise<boolean> => {
      const login = await apiClient.login({ code, deviceUserId: await getDeviceUserId() });
      if (!login.signedIn) {
        if (!replacePerson) return false;
        // Clear first: the new login must never meet the old data, even if this is interrupted.
        await handleClearDevice(login.user.id);
        await apiClient.login({ code, deviceUserId: login.user.id });
      }
      if (!(await claimDevice(login.user.id))) {
        throw new AccessExpiredError(
          'Die Person auf diesem Gerät hat gewechselt. Bitte erneut anmelden.'
        );
      }
      setUser(login.user);
      setAuthRequired(false);
      await triggerSync(false);
      return true;
    },
    [apiClient, handleClearDevice, triggerSync]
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
