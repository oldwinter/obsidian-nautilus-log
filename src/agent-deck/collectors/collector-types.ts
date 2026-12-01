import type {
  AgentProviderId,
  SessionProgressSnapshot,
  SessionStatus,
  TokenUsage,
} from "../../core/v2-types";
import type { LocalHostPort } from "../host/host-port";

export type ProviderGroup = "intl" | "oss" | "cn" | "acp";

export interface ProviderCatalogEntry {
  readonly id: AgentProviderId;
  readonly slug: string;
  readonly displayName: string;
  readonly group: ProviderGroup;
  readonly isContainerAggregator: boolean;
  readonly storageHint: string;
}

export interface CollectedToolCall {
  readonly name: string;
  readonly summary?: string;
  readonly timestampEpochMs?: number;
  readonly failed?: boolean;
}

export interface CollectedRound {
  readonly roundNumber: number;
  readonly userPrompt: string;
  readonly taskSummary: string;
  readonly conclusion: string;
  readonly assistantReply?: string;
  readonly startedAtEpochMs?: number;
  readonly endedAtEpochMs?: number;
  readonly tokens?: number;
  readonly toolCalls: readonly CollectedToolCall[];
}

export interface CollectedSession {
  readonly sessionId: string;
  readonly provider: AgentProviderId;
  readonly nativeSessionId?: string;
  readonly sessionUuid?: string;
  readonly containerProvider?: AgentProviderId;
  readonly parentSessionId?: string;
  readonly isContainerAggregator?: boolean;
  readonly title: string;
  readonly firstPrompt?: string;
  readonly projectName?: string;
  readonly workspacePath?: string;
  readonly model?: string;
  readonly status: SessionStatus;
  readonly startedAtEpochMs: number;
  readonly lastActiveAtEpochMs: number;
  readonly activeMinutes: number;
  readonly intervals?: readonly Readonly<{ readonly startMs: number; readonly endMs: number }>[];
  readonly usage: TokenUsage;
  readonly rounds: readonly CollectedRound[];
  readonly toolCalls: readonly CollectedToolCall[];
  readonly progress?: SessionProgressSnapshot;
  readonly toolCallCount?: number;
  readonly userPromptCount?: number;
  readonly sourcePath?: string;
  readonly boundBlockId?: string;
  readonly boundNotePath?: string;
}

export interface FileByteCursor {
  readonly path: string;
  readonly byteOffset: number;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly carryLine: string;
}

export interface CollectorScanOptions {
  readonly nowEpochMs: number;
  readonly sinceEpochMs?: number;
  readonly maxFiles?: number;
  readonly cursorStore?: IncrementalCursorPort;
}

export interface IncrementalCursorPort {
  get(path: string): FileByteCursor | undefined;
  set(cursor: FileByteCursor): void;
  delete(path: string): void;
  clear(): void;
}

export interface CollectorScanResult {
  readonly provider: AgentProviderId;
  readonly installed: boolean;
  readonly sessions: readonly CollectedSession[];
  readonly scannedFiles: number;
  readonly durationMs: number;
  readonly warning?: string;
}

export interface AgentCollector {
  readonly catalog: ProviderCatalogEntry;
  detect(host: LocalHostPort): Promise<boolean>;
  scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult>;
}

export interface CustomAcpProviderConfig {
  readonly id: `acp:${string}`;
  readonly displayName: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly sessionDir?: string;
  readonly sshHost?: string;
  readonly enabled: boolean;
}
