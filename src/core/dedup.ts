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

function timeWindowsOverlap(
  left: CollectedSession,
  right: CollectedSession,
  toleranceMs = DEFAULT_OVERLAP_TOLERANCE_MS,
): boolean {
  const leftStart = Math.min(left.startedAtEpochMs, left.lastActiveAtEpochMs);
  const leftEnd = Math.max(left.startedAtEpochMs, left.lastActiveAtEpochMs);
  const rightStart = Math.min(right.startedAtEpochMs, right.lastActiveAtEpochMs);
  const rightEnd = Math.max(right.startedAtEpochMs, right.lastActiveAtEpochMs);
  return leftStart <= rightEnd + toleranceMs && rightStart <= leftEnd + toleranceMs;
}

function sameNativeIdentity(nativeSession: CollectedSession, containerSession: CollectedSession): boolean {
  const nativeIds = new Set(
    [nativeSession.sessionId, nativeSession.nativeSessionId, nativeSession.sessionUuid].filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0,
    ),
  );
  const containerRefs = [
    containerSession.nativeSessionId,
    containerSession.sessionUuid,
  ].filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  return containerRefs.some((ref) => nativeIds.has(ref));
}

function fuzzyMatchContainerToNative(
  nativeSession: CollectedSession,
  containerSession: CollectedSession,
): boolean {
  if (!timeWindowsOverlap(nativeSession, containerSession)) return false;
  const nativeCwd = normalizeWorkspacePath(nativeSession.workspacePath);
  const containerCwd = normalizeWorkspacePath(containerSession.workspacePath);
  if (!nativeCwd || !containerCwd || nativeCwd !== containerCwd) return false;

  const nativeFp = normalizePromptFingerprint(
    nativeSession.firstPrompt ?? nativeSession.rounds[0]?.userPrompt ?? nativeSession.title,
  );
  const containerFp = normalizePromptFingerprint(
    containerSession.firstPrompt ?? containerSession.rounds[0]?.userPrompt ?? containerSession.title,
  );
  if (!nativeFp || !containerFp) return false;
  if (nativeFp === containerFp) return true;
  // Require at least 16 chars before allowing prefix matching so short generic titles ("fix", "test") never false-merge
  if (Math.min(nativeFp.length, containerFp.length) < 16) return false;
  return nativeFp.startsWith(containerFp) || containerFp.startsWith(nativeFp);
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
    (baseSession.usage.totalTokens ?? 0) >= (containerSession.usage.totalTokens ?? 0)
      ? baseSession.usage
      : containerSession.usage;
  const startedAtEpochMs = Math.min(baseSession.startedAtEpochMs, containerSession.startedAtEpochMs);
  const lastActiveAtEpochMs = Math.max(baseSession.lastActiveAtEpochMs, containerSession.lastActiveAtEpochMs);
  const activeMinutes = Math.max(baseSession.activeMinutes, containerSession.activeMinutes);

  return Object.freeze({
    ...baseSession,
    title: baseSession.title || containerSession.title,
    ...(baseSession.projectName ?? containerSession.projectName
      ? { projectName: baseSession.projectName ?? containerSession.projectName! }
      : {}),
    ...(baseSession.workspacePath ?? containerSession.workspacePath
      ? { workspacePath: baseSession.workspacePath ?? containerSession.workspacePath! }
      : {}),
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

  // Pass 2a: Exact nativeSessionId / sessionUuid match
  for (let cIdx = 0; cIdx < containerSessions.length; cIdx += 1) {
    const container = containerSessions[cIdx]!;
    const nIdx = nativeSessions.findIndex((native) => sameNativeIdentity(native, container));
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

  // Pass 2b: Fuzzy `(normalizedCwd + overlappingTimeWindow + normalizedFirstPromptFingerprint)`
  for (let cIdx = 0; cIdx < containerSessions.length; cIdx += 1) {
    if (matchedContainers.has(cIdx)) continue;
    const container = containerSessions[cIdx]!;
    const nIdx = nativeSessions.findIndex((native) => fuzzyMatchContainerToNative(native, container));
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

  const finalSessions = provisional
    .map((session) => {
      const uniqueIds = new Set<string>([session.sessionId, ...session.mergedSourceSessionIds]);
      let count = 0;
      for (const id of uniqueIds) {
        count += childCounts.get(id) ?? 0;
      }
      if (count === session.subsessionCount) return session;
      return Object.freeze({ ...session, subsessionCount: count });
    })
    .sort(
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
