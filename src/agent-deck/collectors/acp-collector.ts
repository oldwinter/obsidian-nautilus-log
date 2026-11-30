import type { LocalHostPort } from "../host/host-port";
import { buildSshInvocation, isValidSshHost } from "../host/ssh-command";
import type {
  AgentCollector,
  CollectedSession,
  CollectorScanOptions,
  CollectorScanResult,
  CustomAcpProviderConfig,
  ProviderCatalogEntry,
} from "./collector-types";
import {
  asRecord,
  buildSessionFromJsonDocument,
  createDirectorySessionCollector,
} from "./providers/provider-helpers";

const SAFE_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * Validates and normalizes a user-defined Custom ACP provider configuration.
 * Supports local session directories, local ACP CLI commands, and remote SSH wrappers.
 */
export function validateCustomAcpConfig(raw: unknown): CustomAcpProviderConfig | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawId = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
  const slug = rawId.startsWith("acp:") ? rawId.slice(4) : rawId;
  if (!SAFE_SLUG.test(slug)) return undefined;

  const displayName =
    typeof rec.displayName === "string" && rec.displayName.trim().length > 0
      ? rec.displayName.trim().slice(0, 60)
      : slug;
  const command =
    typeof rec.command === "string" && rec.command.trim().length > 0 && !rec.command.includes("\0")
      ? rec.command.trim()
      : undefined;
  const args = Array.isArray(rec.args)
    ? Object.freeze(rec.args.filter((a): a is string => typeof a === "string" && !a.includes("\0")))
    : undefined;
  const sessionDir =
    typeof rec.sessionDir === "string" && rec.sessionDir.trim().length > 0 && !rec.sessionDir.includes("\0")
      ? rec.sessionDir.trim()
      : undefined;
  const sshHost =
    typeof rec.sshHost === "string" && isValidSshHost(rec.sshHost)
      ? rec.sshHost.trim()
      : undefined;
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : true;

  if (!command && !sessionDir) return undefined;

  return Object.freeze({
    id: `acp:${slug}` as `acp:${string}`,
    displayName,
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(sessionDir ? { sessionDir } : {}),
    ...(sshHost ? { sshHost } : {}),
    enabled,
  });
}

function expandTilde(host: LocalHostPort, rawPath: string): string {
  if (rawPath === "~") return host.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return host.joinPath(host.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Creates an `AgentCollector` for any user-configured Custom ACP CLI (e.g. Kiro, Mistral Vibe,
 * or remote SSH-wrapped agent) without shell interpolation (`shell: false`).
 */
export function createCustomAcpCollector(config: CustomAcpProviderConfig): AgentCollector {
  const catalog: ProviderCatalogEntry = Object.freeze({
    id: config.id,
    slug: config.id.slice(4),
    displayName: config.displayName,
    group: "acp",
    isContainerAggregator: false,
    storageHint: config.sshHost
      ? `ssh://${config.sshHost} (${config.command ?? "acp"})`
      : config.sessionDir ?? config.command ?? "custom ACP",
  });

  return Object.freeze({
    catalog,

    async detect(host: LocalHostPort): Promise<boolean> {
      if (!config.enabled) return false;
      if (config.sessionDir) {
        if (await host.pathExists(expandTilde(host, config.sessionDir))) return true;
      }
      if (config.command) {
        if (config.sshHost) return true;
        const probe = await host.spawnLocal(config.command, ["--version"], { timeoutMs: 3_000 });
        if (probe.ok || probe.errorCode !== "ENOENT") return true;
      }
      return false;
    },

    async scan(host: LocalHostPort, options: CollectorScanOptions): Promise<CollectorScanResult> {
      const t0 = Date.now();
      if (!config.enabled) {
        return Object.freeze({
          provider: config.id,
          installed: false,
          sessions: Object.freeze([]),
          scannedFiles: 0,
          durationMs: Date.now() - t0,
        });
      }

      const sessions: CollectedSession[] = [];
      let scannedFiles = 0;
      let installed = false;
      let warning: string | undefined;

      // 1. Local session directory scan if configured
      if (config.sessionDir) {
        const dirCollector = createDirectorySessionCollector({
          catalog,
          resolveRoots: (h) => [expandTilde(h, config.sessionDir!)],
          extensions: [".jsonl", ".json"],
        });
        const dirRes = await dirCollector.scan(host, options);
        if (dirRes.installed) installed = true;
        scannedFiles += dirRes.scannedFiles;
        sessions.push(...dirRes.sessions);
      }

      // 2. Local or SSH CLI JSON query if configured
      if (config.command) {
        const cliArgs = [...(config.args ?? []), "--list-sessions", "--json"];
        let spawnRes;
        if (config.sshHost) {
          if (!isValidSshHost(config.sshHost)) {
            warning = `Custom ACP ${config.displayName} rejected invalid SSH host`;
          } else {
            const sshInv = buildSshInvocation(config.sshHost, config.command, cliArgs);
            spawnRes = await host.spawnLocal(sshInv.command, sshInv.args, { timeoutMs: 8_000 });
          }
        } else {
          spawnRes = await host.spawnLocal(config.command, cliArgs, { timeoutMs: 8_000 });
        }

        if (spawnRes?.ok) {
          installed = true;
          try {
            const payload = JSON.parse(spawnRes.stdout) as unknown;
            const list = Array.isArray(payload)
              ? payload
              : Array.isArray(asRecord(payload)?.sessions)
                ? (asRecord(payload)!.sessions as readonly unknown[])
                : [];
            list.forEach((entry, index) => {
              const jsonText = JSON.stringify(entry);
              const parsed = buildSessionFromJsonDocument(
                config.id,
                config.sshHost ? `ssh://${config.sshHost}/${config.command}` : config.command!,
                `${catalog.slug}-${index + 1}`,
                jsonText,
                options.nowEpochMs,
                options.nowEpochMs,
              );
              if (
                parsed
                && (options.sinceEpochMs === undefined || parsed.lastActiveAtEpochMs >= options.sinceEpochMs)
              ) {
                sessions.push(parsed);
              }
            });
          } catch {
            warning = `Custom ACP ${config.displayName} returned non-JSON output`;
          }
        } else if (spawnRes && spawnRes.errorCode !== "ENOENT") {
          installed = true;
          warning = `Custom ACP ${config.displayName} exited with code ${String(spawnRes.exitCode ?? spawnRes.errorCode ?? "unknown")}`;
        }
      }

      return Object.freeze({
        provider: config.id,
        installed,
        sessions: Object.freeze(sessions),
        scannedFiles,
        durationMs: Date.now() - t0,
        ...(warning ? { warning } : {}),
      });
    },
  });
}
