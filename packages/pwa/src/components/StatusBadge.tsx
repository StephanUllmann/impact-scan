import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  CloudOff,
  HelpCircle,
  Loader2,
  OctagonX,
} from 'lucide-react';
import type { EvaluationStatus } from '@impact-scan/shared';
import type { ScanSyncState } from '../storage/db.js';

export interface StatusDisplay {
  label: string;
  cssVariant: 'avoid' | 'concern' | 'stale' | 'unknown' | 'clear' | 'pending';
}

export function getEvaluationDisplay(status: EvaluationStatus): StatusDisplay {
  switch (status) {
    case 'avoid':
      return { label: 'Meiden', cssVariant: 'avoid' };
    case 'concern':
      return { label: 'Bedenken', cssVariant: 'concern' };
    case 'stale':
      return { label: 'Veraltet', cssVariant: 'stale' };
    case 'unknown':
      return { label: 'Unbekannt', cssVariant: 'unknown' };
    case 'clear':
      return { label: 'Unauffällig', cssVariant: 'clear' };
  }
}

export function getSyncDisplay(syncState: ScanSyncState): StatusDisplay {
  switch (syncState) {
    case 'syncing':
      return { label: 'Wird geprüft', cssVariant: 'pending' };
    case 'pending_upload':
    case 'retry_scheduled':
      return { label: 'Für später gespeichert', cssVariant: 'pending' };
    case 'auth_required':
      return { label: 'Anmeldung nötig', cssVariant: 'concern' };
    case 'error':
      return { label: 'Prüfung offen', cssVariant: 'unknown' };
    default:
      return { label: 'Gespeichert', cssVariant: 'unknown' };
  }
}

export function StatusBadge({
  evaluationStatus,
  syncState,
  isPersonalOverride,
}: {
  evaluationStatus: EvaluationStatus | null;
  syncState?: ScanSyncState;
  isPersonalOverride?: boolean;
}) {
  if (!evaluationStatus && syncState) {
    const info = getSyncDisplay(syncState);
    return (
      <span className={`status-badge status-badge--${info.cssVariant}`}>
        {syncState === 'syncing' ? (
          <Loader2 size={16} aria-hidden="true" />
        ) : (
          <CloudOff size={16} aria-hidden="true" />
        )}
        <span>{info.label}</span>
      </span>
    );
  }

  const status = evaluationStatus ?? 'unknown';
  const info = getEvaluationDisplay(status);

  const Icon =
    status === 'avoid'
      ? OctagonX
      : status === 'concern'
        ? AlertTriangle
        : status === 'stale'
          ? Clock
          : status === 'clear'
            ? CheckCircle2
            : HelpCircle;

  return (
    <span className={`status-badge status-badge--${info.cssVariant}`}>
      <Icon size={16} aria-hidden="true" />
      <span>{info.label}</span>
      {isPersonalOverride && <span>· Deine Einschätzung</span>}
    </span>
  );
}
