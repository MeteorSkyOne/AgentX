import type { DiagramFormat, DiagramRecord } from "../schema.ts";

export interface DiagramDraftSnapshot {
  title: string;
  format: DiagramFormat;
  description: string;
  source: string;
}

export interface ActiveChainDraft {
  chainId: number;
  draft: DiagramDraftSnapshot;
  draftRevision: number;
  baseVersion: number;
}

export interface PendingSaveOp {
  opId: number;
  chainId: number;
  draft: DiagramDraftSnapshot;
  /** Monotonic draft edit revision captured when this save was submitted. */
  draftRevision: number;
  /**
   * Effective server version this save expects. Starts at the draft's baseVersion at submit
   * time and advances ONLY when an earlier op in the SAME chainId confirms a transition.
   */
  effectiveExpectedVersion: number;
}

export interface UnhandledSaveFailure {
  opId: number;
  chainId: number;
  draft: DiagramDraftSnapshot;
  draftRevision: number;
  baseVersion: number;
  isConflict: boolean;
  message: string;
  current?: DiagramRecord;
}

export interface DiagramEntryState {
  server: DiagramRecord | null;
  pendingOps: PendingSaveOp[];
  transitionsByChain: Map<number, Map<number, number>>;
  unhandledFailure: UnhandledSaveFailure | null;
  /** Latest local edit made while this entry has pending saves or an unresolved failure. */
  latestDraft: ActiveChainDraft | null;
  /** Highest save opId submitted on this entry (used to bound explicit Reload latest). */
  lastSubmittedOpId: number;
  /** Explicit user-abandonment boundary set by `reloadLatestInEditor`. */
  abandonedUpToOpId: number;
}

export interface EditorSnapshot {
  diagramId: string;
  server: DiagramRecord;
  draft: DiagramDraftSnapshot;
  draftRevision: number;
  draftBaseVersion: number;
  draftChainId: number;
  /** Op ID that a clean/submitted draft is waiting to settle, or null once locally edited. */
  awaitingOpId: number | null;
  dirty: boolean;
  conflictRecord: DiagramRecord | null;
  errorMessage: string | null;
  errorOpId: number | null;
  statusMessage: string | null;
}

export interface SaveFailureInfo {
  isConflict: boolean;
  message: string;
  current?: DiagramRecord;
}

export const EMPTY_DIAGRAM_DRAFT: DiagramDraftSnapshot = {
  title: "",
  format: "mermaid",
  description: "",
  source: "",
};

const MAX_TRANSITIONS_PER_CHAIN = 64;
const MAX_TRANSITION_HOPS = 64;

let editChainCounter = 1;
let saveOpCounter = 1;
let draftRevisionCounter = 1;

export function nextDiagramEditChainId(): number {
  return editChainCounter++;
}

export function nextDiagramSaveOpId(): number {
  return saveOpCounter++;
}

export function nextDiagramDraftRevision(): number {
  return draftRevisionCounter++;
}

export function createEmptyDiagramEntry(): DiagramEntryState {
  return {
    server: null,
    pendingOps: [],
    transitionsByChain: new Map(),
    unhandledFailure: null,
    latestDraft: null,
    lastSubmittedOpId: 0,
    abandonedUpToOpId: 0,
  };
}

export function draftFromRecord(record: DiagramRecord): DiagramDraftSnapshot {
  return {
    title: record.title,
    format: record.format,
    description: record.description,
    source: record.source,
  };
}

export function formatSaveFailureBanner(failure: SaveFailureInfo): string {
  return failure.isConflict && failure.current
    ? `Save conflict: ${failure.message}`
    : `Save diagram failed: ${failure.message}`;
}

export function observeServerRecord(
  entry: DiagramEntryState,
  record: DiagramRecord,
): DiagramRecord {
  if (!entry.server || record.version >= entry.server.version) {
    entry.server = record;
  }
  return entry.server;
}

export function mergeWithKnownServer(
  entry: DiagramEntryState | undefined,
  record: DiagramRecord,
): DiagramRecord {
  if (entry?.server && entry.server.version > record.version) {
    return entry.server;
  }
  return record;
}

export function mergeDiagramListMonotonic(
  prev: DiagramRecord[],
  incoming: DiagramRecord,
  formatFilter: "" | DiagramFormat,
): DiagramRecord[] {
  const matchesFilter = !formatFilter || formatFilter === incoming.format;
  const existing = prev.find((d) => d.id === incoming.id);
  if (existing) {
    if (incoming.version < existing.version) return prev;
    if (!matchesFilter) return prev.filter((d) => d.id !== incoming.id);
    return prev.map((d) => (d.id === incoming.id ? incoming : d));
  }
  return matchesFilter ? [incoming, ...prev] : prev;
}

export function didFilterMembershipChange(
  prevList: DiagramRecord[],
  previousServerFormat: DiagramFormat | null,
  incoming: DiagramRecord,
  formatFilter: "" | DiagramFormat,
): boolean {
  if (!formatFilter) return false;
  const nowMatches = incoming.format === formatFilter;
  const wasInList = prevList.some((d) => d.id === incoming.id);
  const previouslyMatched =
    previousServerFormat !== null ? previousServerFormat === formatFilter : wasInList;
  return nowMatches !== previouslyMatched || (wasInList && !nowMatches);
}

export function pageHasFilterFormatMismatch(
  records: DiagramRecord[],
  formatFilter: "" | DiagramFormat,
): boolean {
  return Boolean(formatFilter) && records.some((d) => d.format !== formatFilter);
}

export function recordEntryVersionTransition(
  entry: DiagramEntryState,
  chainId: number,
  fromVersion: number,
  toVersion: number,
): void {
  if (toVersion <= fromVersion) return;
  let transitions = entry.transitionsByChain.get(chainId);
  if (!transitions) {
    transitions = new Map();
    entry.transitionsByChain.set(chainId, transitions);
  }
  transitions.delete(fromVersion);
  transitions.set(fromVersion, toVersion);
  while (transitions.size > MAX_TRANSITIONS_PER_CHAIN) {
    const oldest = transitions.keys().next().value;
    if (oldest === undefined) break;
    transitions.delete(oldest);
  }
}

export function resolveEntryExpectedVersion(
  entry: DiagramEntryState,
  chainId: number,
  baseVersion: number,
): number {
  const transitions = entry.transitionsByChain.get(chainId);
  if (!transitions) return baseVersion;
  let current = baseVersion;
  for (let hop = 0; hop < MAX_TRANSITION_HOPS; hop += 1) {
    const next = transitions.get(current);
    if (next === undefined || next <= current) break;
    current = next;
  }
  return current;
}
