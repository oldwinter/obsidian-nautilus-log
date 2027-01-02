import type { CollectedSession } from "../agent-deck/collectors/collector-types";
import type { AgentProviderId } from "./v2-types";

const CONTAINER_PROVIDERS: ReadonlySet<AgentProviderId> = new Set([
  "t3-code",
  "cindy",
  "orca",
]);

const DEFAULT_OVERLAP_TOLERANCE_MS = 5 * 60_000;

export interface DeduplicatedSession extends CollectedSession {
  readonly hostedBy?: AgentProviderId;
  readonly hostedByContainers?: readonly AgentProviderId[];
  readonly containerSessionId?: string;
  readonly subsessionCount: number;
  readonly mergedSourceSessionIds: readonly string[];
}

export interface DeduplicationResult {
  readonly sessions: readonly DeduplicatedSession[];
  readonly deduplicatedCount: number;
}

export function normalizeWorkspacePath(raw?: string): string {
  if (!raw) return "";
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function normalizePromptFingerprint(raw?: string): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

function isContainerSession(session: CollectedSession): boolean {
  return session.isContainerAggregator === true || CONTAINER_PROVIDERS.has(session.provider);
}

interface IndexedNativeFuzzy {
  readonly nIdx: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly fp: string;
}

function resolvedUsageTotal(usage: CollectedSession["usage"]): number {
  if (usage.totalTokens !== undefined && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  let sum = 0;
  if (usage.inputTokens !== undefined && Number.isFinite(usage.inputTokens)) sum += usage.inputTokens;
  if (usage.outputTokens !== undefined && Number.isFinite(usage.outputTokens)) sum += usage.outputTokens;
  if (usage.cacheReadTokens !== undefined && Number.isFinite(usage.cacheReadTokens)) sum += usage.cacheReadTokens;
  if (usage.cacheWriteTokens !== undefined && Number.isFinite(usage.cacheWriteTokens)) sum += usage.cacheWriteTokens;
  return sum;
}

function mergeNativeWithContainer(
  nativeSession: CollectedSession,
  containerSession: CollectedSession,
  prior?: DeduplicatedSession,
): DeduplicatedSession {
  const mergedIds = [
    ...new Set([...(prior?.mergedSourceSessionIds ?? []), nativeSession.sessionId, containerSession.sessionId]),
  ];
  const hostedByContainers = [
    ...new Set([
      ...(prior?.hostedByContainers ?? (prior?.hostedBy ? [prior.hostedBy] : [])),
      containerSession.provider,
    ]),
  ];
  const baseSession = prior ?? nativeSession;
  const mergedRounds =
    baseSession.rounds.length >= containerSession.rounds.length
      ? baseSession.rounds
      : containerSession.rounds;
  const mergedUsage =
    resolvedUsageTotal(baseSession.usage) >= resolvedUsageTotal(containerSession.usage)
      ? baseSession.usage
      : containerSession.usage;
  const startedAtEpochMs = Math.min(baseSession.startedAtEpochMs, containerSession.startedAtEpochMs);
  const lastActiveAtEpochMs = Math.max(baseSession.lastActiveAtEpochMs, containerSession.lastActiveAtEpochMs);
  const activeMinutes = Math.max(baseSession.activeMinutes, containerSession.activeMinutes);
  const boundBlockId = baseSession.boundBlockId ?? containerSession.boundBlockId;
  const boundNotePath = baseSession.boundNotePath ?? containerSession.boundNotePath;

  return Object.freeze({
    ...baseSession,
    title: baseSession.title || containerSession.title,
    ...(baseSession.projectName ?? containerSession.projectName
      ? { projectName: baseSession.projectName ?? containerSession.projectName! }
      : {}),
    ...(baseSession.workspacePath ?? containerSession.workspacePath
      ? { workspacePath: baseSession.workspacePath ?? containerSession.workspacePath! }
      : {}),
    ...(boundBlockId !== undefined ? { boundBlockId } : {}),
    ...(boundNotePath !== undefined ? { boundNotePath } : {}),
    startedAtEpochMs,
    lastActiveAtEpochMs,
    activeMinutes,
    usage: mergedUsage,
    rounds: mergedRounds,
    containerProvider: hostedByContainers[0]!,
    hostedBy: hostedByContainers[0]!,
    hostedByContainers: Object.freeze(hostedByContainers),
    containerSessionId: prior?.containerSessionId ?? containerSession.sessionId,
    subsessionCount: 0,
    mergedSourceSessionIds: Object.freeze(mergedIds),
  });
}

/**
 * Deterministic deduplication across multi-agent container aggregators (T3 Code, Cindy, Orca)
 * and underlying native agent sessions (Claude Code, Codex, Antigravity, etc.).
 *
 * Guarantees:
 * - Zero double-counting of tokens, rounds, or active durations.
 * - Preserves container provenance (`hostedBy`, `containerSessionId`) and `subsessionCount`.
 * - Standalone container sessions with no matching native record are retained intact.
 */
export function deduplicateCollectedSessions(
  sessions: readonly CollectedSession[],
): DeduplicationResult {
  if (sessions.length === 0) {
    return Object.freeze({ sessions: Object.freeze([]), deduplicatedCount: 0 });
  }

  // Step 1: Collapse exact duplicate `(provider, sessionId)` entries deterministically
  const byUniqueKey = new Map<string, CollectedSession>();
  let exactDupes = 0;
  for (const session of sessions) {
    const key = `${session.provider}::${session.sessionId}`;
    const existing = byUniqueKey.get(key);
    if (!existing) {
      byUniqueKey.set(key, session);
    } else {
      exactDupes += 1;
      const pickNew =
        session.lastActiveAtEpochMs > existing.lastActiveAtEpochMs
        || (session.lastActiveAtEpochMs === existing.lastActiveAtEpochMs
          && session.rounds.length > existing.rounds.length);
      if (pickNew) byUniqueKey.set(key, session);
    }
  }

  const unique = [...byUniqueKey.values()].sort(
    (a, b) =>
      a.startedAtEpochMs - b.startedAtEpochMs
      || a.provider.localeCompare(b.provider)
      || a.sessionId.localeCompare(b.sessionId),
  );

  const nativeSessions: CollectedSession[] = [];
  const containerSessions: CollectedSession[] = [];
  for (const session of unique) {
    if (isContainerSession(session)) containerSessions.push(session);
    else nativeSessions.push(session);
  }

  // Step 2: Match container sessions onto native sessions (exact UUID first, then cwd+time+prompt)
  const mergedNative = new Map<number, DeduplicatedSession>();
  const matchedContainers = new Set<number>();
  let containerDupes = 0;

  // Pass 2a: Exact nativeSessionId / sessionUuid match (O(N + M) via ID index)
  if (containerSessions.length > 0 && nativeSessions.length > 0) {
    const nativeIndexById = new Map<string, number>();
    for (let nIdx = 0; nIdx < nativeSessions.length; nIdx += 1) {
      const native = nativeSessions[nIdx]!;
      if (typeof native.sessionId === "string" && native.sessionId.trim().length > 0 && !nativeIndexById.has(native.sessionId)) {
        nativeIndexById.set(native.sessionId, nIdx);
      }
      if (typeof native.nativeSessionId === "string" && native.nativeSessionId.trim().length > 0 && !nativeIndexById.has(native.nativeSessionId)) {
        nativeIndexById.set(native.nativeSessionId, nIdx);
      }
      if (typeof native.sessionUuid === "string" && native.sessionUuid.trim().length > 0 && !nativeIndexById.has(native.sessionUuid)) {
        nativeIndexById.set(native.sessionUuid, nIdx);
      }
    }

    for (let cIdx = 0; cIdx < containerSessions.length; cIdx += 1) {
      const container = containerSessions[cIdx]!;
      let nIdx = -1;
      const refA = container.nativeSessionId;
      if (typeof refA === "string" && refA.trim().length > 0) {
        const hit = nativeIndexById.get(refA);
        if (hit !== undefined) nIdx = hit;
      }
      const refB = container.sessionUuid;
      if (typeof refB === "string" && refB.trim().length > 0) {
        const hit = nativeIndexById.get(refB);
        if (hit !== undefined && (nIdx < 0 || hit < nIdx)) nIdx = hit;
      }
      if (nIdx >= 0) {
        const prior = mergedNative.get(nIdx);
        const base = nativeSessions[nIdx]!;
        mergedNative.set(
          nIdx,
          mergeNativeWithContainer(base, container, prior),
        );
        matchedContainers.add(cIdx);
        containerDupes += 1;
      }
    }
  }

  // Pass 2b: Fuzzy `(normalizedCwd + overlappingTimeWindow + normalizedFirstPromptFingerprint)`.
  // Both exact equality and `>= 16`-char prefix matching share `fp.slice(0, 16)`, so bucketing
  // by `${cwd}\0${fp.slice(0, 16)}` preserves exact `findIndex` tie-breaking in O(N + M).
  if (matchedContainers.size < containerSessions.length && nativeSessions.length > 0) {
    const nativesByCwdAndPrefix = new Map<string, IndexedNativeFuzzy[]>();
    for (let nIdx = 0; nIdx < nativeSessions.length; nIdx += 1) {
      const native = nativeSessions[nIdx]!;
      const cwd = normalizeWorkspacePath(native.workspacePath);
      if (!cwd) continue;
      const fp = normalizePromptFingerprint(
        native.firstPrompt ?? native.rounds[0]?.userPrompt ?? native.title,
      );
      if (!fp) continue;
      const key = `${cwd}\0${fp.slice(0, 16)}`;
      let bucket = nativesByCwdAndPrefix.get(key);
      if (!bucket) {
        bucket = [];
        nativesByCwdAndPrefix.set(key, bucket);
      }
      bucket.push({
        nIdx,
        startMs: Math.min(native.startedAtEpochMs, native.lastActiveAtEpochMs),
        endMs: Math.max(native.startedAtEpochMs, native.lastActiveAtEpochMs),
        fp,
      });
    }

    for (let cIdx = 0; cIdx < containerSessions.length; cIdx += 1) {
      if (matchedContainers.has(cIdx)) continue;
      const container = containerSessions[cIdx]!;
      const containerCwd = normalizeWorkspacePath(container.workspacePath);
      if (!containerCwd) continue;
      const containerFp = normalizePromptFingerprint(
        container.firstPrompt ?? container.rounds[0]?.userPrompt ?? container.title,
      );
      if (!containerFp) continue;
      const bucket = nativesByCwdAndPrefix.get(`${containerCwd}\0${containerFp.slice(0, 16)}`);
      if (!bucket) continue;

      const cStart = Math.min(container.startedAtEpochMs, container.lastActiveAtEpochMs);
      const cEnd = Math.max(container.startedAtEpochMs, container.lastActiveAtEpochMs);
      let nIdx = -1;
      for (let i = 0; i < bucket.length; i += 1) {
        const candidate = bucket[i]!;
        if (candidate.startMs > cEnd + DEFAULT_OVERLAP_TOLERANCE_MS) continue;
        if (cStart > candidate.endMs + DEFAULT_OVERLAP_TOLERANCE_MS) continue;
        if (
          candidate.fp === containerFp
          || (Math.min(candidate.fp.length, containerFp.length) >= 16
            && (candidate.fp.startsWith(containerFp) || containerFp.startsWith(candidate.fp)))
        ) {
          nIdx = candidate.nIdx;
          break;
        }
      }
      if (nIdx >= 0) {
        const prior = mergedNative.get(nIdx);
        const base = nativeSessions[nIdx]!;
        mergedNative.set(
          nIdx,
          mergeNativeWithContainer(base, container, prior),
        );
        matchedContainers.add(cIdx);
        containerDupes += 1;
      }
    }
  }

  // Build provisional list (all natives + unmatched standalone containers)
  const provisional: DeduplicatedSession[] = [];
  for (let nIdx = 0; nIdx < nativeSessions.length; nIdx += 1) {
    const merged = mergedNative.get(nIdx);
    if (merged) {
      provisional.push(merged);
    } else {
      const native = nativeSessions[nIdx]!;
      provisional.push(
        Object.freeze({
          ...native,
          subsessionCount: 0,
          mergedSourceSessionIds: Object.freeze([native.sessionId]),
        }),
      );
    }
  }
  for (let cIdx = 0; cIdx < containerSessions.length; cIdx += 1) {
    if (matchedContainers.has(cIdx)) continue;
    const standalone = containerSessions[cIdx]!;
    provisional.push(
      Object.freeze({
        ...standalone,
        subsessionCount: 0,
        mergedSourceSessionIds: Object.freeze([standalone.sessionId]),
      }),
    );
  }

  // Step 3: Compute accurate subsessionCount across native + merged container parentSessionIds (`P2-6`)
  const childCounts = new Map<string, number>();
  for (const session of provisional) {
    const pid = session.parentSessionId;
    if (pid && pid !== session.sessionId && !session.mergedSourceSessionIds.includes(pid)) {
      childCounts.set(pid, (childCounts.get(pid) ?? 0) + 1);
    }
  }

  const finalSessions = (
    childCounts.size === 0
      ? provisional
      : provisional.map((session) => {
          let count = 0;
          const uniqueIds = new Set<string>([session.sessionId, ...session.mergedSourceSessionIds]);
          if (session.nativeSessionId) uniqueIds.add(session.nativeSessionId);
          if (session.sessionUuid) uniqueIds.add(session.sessionUuid);
          for (const id of uniqueIds) {
            count += childCounts.get(id) ?? 0;
          }
          if (count === session.subsessionCount) return session;
          return Object.freeze({ ...session, subsessionCount: count });
        })
  ).sort(
    (a, b) =>
      b.lastActiveAtEpochMs - a.lastActiveAtEpochMs
      || a.provider.localeCompare(b.provider)
      || a.sessionId.localeCompare(b.sessionId),
  );

  return Object.freeze({
    sessions: Object.freeze(finalSessions),
    deduplicatedCount: exactDupes + containerDupes,
  });
}
