import type { EvidenceRecord, SnapshotData, StatementType } from './schemas.js';
import { parseIsoMs } from './validity.js';

export function indexEvidence(data: SnapshotData, gtin: string, evalMs: number) {
  const activeEvidenceMap = new Map<string, EvidenceRecord>();
  const allEvidenceIdsReferenced = new Set<string>();

  for (const ev of data.evidence) {
    const retractedMs = parseIsoMs(ev.retractedAt);
    if (retractedMs !== null && retractedMs <= evalMs) {
      continue;
    }
    activeEvidenceMap.set(ev.id, ev);
  }

  // Index statement evidence links
  const stmtSupport = new Map<string, string[]>();
  const stmtDispute = new Map<string, string[]>();
  const stmtHadAnyEvidenceRecord = new Set<string>();

  for (const link of data.statementEvidence) {
    const key = `${link.statementType}:${link.statementId}`;
    stmtHadAnyEvidenceRecord.add(key);
    if (!activeEvidenceMap.has(link.evidenceId)) {
      continue; // Retracted evidence immediately removed
    }
    if (link.stance === 'supports') {
      const list = stmtSupport.get(key) ?? [];
      list.push(link.evidenceId);
      stmtSupport.set(key, list);
    } else {
      const list = stmtDispute.get(key) ?? [];
      list.push(link.evidenceId);
      stmtDispute.set(key, list);
    }
  }

  function getEvidenceFor(type: StatementType, id: string) {
    const key = `${type}:${id}`;
    const supports = stmtSupport.get(key) ?? [];
    const disputes = stmtDispute.get(key) ?? [];
    const allRetracted = stmtHadAnyEvidenceRecord.has(key) && supports.length === 0 && disputes.length === 0;
    return { supports, disputes, allRetracted };
  }

  // Products without an oval can still have an OFF catalog source.
  for (const record of activeEvidenceMap.values()) {
    if (record.datasetId === gtin && record.sourceName.startsWith('Open Food Facts')) {
      allEvidenceIdsReferenced.add(record.id);
    }
  }
  for (const observation of data.observations) {
    if (observation.gtin !== gtin || observation.confirmationStatus === 'rejected') continue;
    const evidence = getEvidenceFor('pack_observation', observation.id);
    for (const id of [...evidence.supports, ...evidence.disputes]) allEvidenceIdsReferenced.add(id);
  }
  return { getEvidenceFor, allEvidenceIdsReferenced };
}

export type EvidenceIndex = ReturnType<typeof indexEvidence>;

export function collectEvidence(all: EvidenceRecord[], ids: string[]): EvidenceRecord[] {
  const referenced = new Set(ids);
  return all.filter(e => referenced.has(e.id));
}
