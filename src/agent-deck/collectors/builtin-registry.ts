import type { AgentProviderId } from "../../core/v2-types";
import type { LocalHostPort } from "../host/host-port";
import { createCustomAcpCollector, validateCustomAcpConfig } from "./acp-collector";
import type {
  AgentCollector,
  CustomAcpProviderConfig,
  ProviderCatalogEntry,
} from "./collector-types";
import { CN_AND_EXTRA_COLLECTORS, CN_PROVIDER_CATALOG } from "./providers/cn-providers";
import { INTL_COLLECTORS, INTL_PROVIDER_CATALOG } from "./providers/intl-providers";
import { OSS_COLLECTORS, OSS_PROVIDER_CATALOG } from "./providers/oss-providers";

export const MAX_PRIMARY_AGENTS = 2;

export const BUILTIN_PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = Object.freeze([
  ...INTL_PROVIDER_CATALOG,
  ...OSS_PROVIDER_CATALOG,
  ...CN_PROVIDER_CATALOG,
]);

export const BUILTIN_COLLECTORS: readonly AgentCollector[] = Object.freeze([
  ...INTL_COLLECTORS,
  ...OSS_COLLECTORS,
  ...CN_AND_EXTRA_COLLECTORS,
]);

export interface InstalledProviderStatus {
  readonly catalog: ProviderCatalogEntry;
  readonly installed: boolean;
  readonly isPrimary: boolean;
}

export function normalizePrimaryAgents(
  candidates: readonly AgentProviderId[],
): readonly AgentProviderId[] {
  const unique: AgentProviderId[] = [];
  for (const id of candidates) {
    if (!unique.includes(id)) unique.push(id);
    if (unique.length >= MAX_PRIMARY_AGENTS) break;
  }
  return Object.freeze(unique);
}

export function createCollectorRegistry(
  customAcpConfigs: readonly CustomAcpProviderConfig[] = [],
): readonly AgentCollector[] {
  const validCustom: AgentCollector[] = [];
  const seen = new Set<string>(BUILTIN_COLLECTORS.map((c) => c.catalog.id));
  for (const raw of customAcpConfigs) {
    const valid = validateCustomAcpConfig(raw);
    if (!valid || seen.has(valid.id)) continue;
    seen.add(valid.id);
    validCustom.push(createCustomAcpCollector(valid));
  }
  return Object.freeze([...BUILTIN_COLLECTORS, ...validCustom]);
}

/**
 * Probes every built-in (19+) and custom ACP collector via `LocalHostPort` without network I/O.
 */
export async function detectInstalledProviders(
  host: LocalHostPort,
  customAcpConfigs: readonly CustomAcpProviderConfig[] = [],
  primaryAgents: readonly AgentProviderId[] = [],
): Promise<readonly InstalledProviderStatus[]> {
  const collectors = createCollectorRegistry(customAcpConfigs);
  const primaries = new Set(normalizePrimaryAgents(primaryAgents));
  const statuses = await Promise.all(
    collectors.map(async (collector) => {
      const installed = await collector.detect(host).catch(() => false);
      return Object.freeze({
        catalog: collector.catalog,
        installed,
        isPrimary: primaries.has(collector.catalog.id),
      });
    }),
  );
  return Object.freeze(statuses);
}

export interface CollectorScanWindow {
  readonly collector: AgentCollector;
  readonly isPrimary: boolean;
  readonly sinceEpochMs: number;
}

/**
 * Enforces the primary-agent scan rule:
 * - Up to 2 primary agents scan full history (`historyDays`, e.g. 7/30/120 days).
 * - Remaining secondary agents scan today only (`todayStartEpochMs`) by default to keep rescans fast.
 */
export function resolveCollectorScanWindows(
  collectors: readonly AgentCollector[],
  primaryAgents: readonly AgentProviderId[],
  todayStartEpochMs: number,
  historyDays: number,
  fullHistorySinceEpochMs?: number,
): readonly CollectorScanWindow[] {
  const primaries = new Set(normalizePrimaryAgents(primaryAgents));
  const safeDays = Math.max(1, Math.min(365, Math.floor(historyDays)));
  const fullHistorySince =
    fullHistorySinceEpochMs ?? (todayStartEpochMs - (safeDays - 1) * 86_400_000);

  return Object.freeze(
    collectors.map((collector) => {
      const isPrimary = primaries.has(collector.catalog.id);
      return Object.freeze({
        collector,
        isPrimary,
        sinceEpochMs: isPrimary ? fullHistorySince : todayStartEpochMs,
      });
    }),
  );
}
