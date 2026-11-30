import type { LocalHostPort } from "../host/host-port";

export interface SqliteCandidateQuery {
  readonly sql: string;
  readonly params?: readonly unknown[];
}

export interface SqliteSafeReadResult {
  readonly ok: boolean;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly unavailable?: boolean;
}

/**
 * Executes ordered candidate read-only SQLite queries against `dbPath` so schema variations
 * across app versions degrade gracefully without throwing or mutating WAL/DB files.
 */
export async function readSqliteRowsSafe(
  host: LocalHostPort,
  dbPath: string,
  candidates: readonly SqliteCandidateQuery[],
): Promise<SqliteSafeReadResult> {
  if (candidates.length === 0) {
    return Object.freeze({ ok: false, rows: Object.freeze([]) });
  }
  for (const candidate of candidates) {
    const result = await host.querySqliteReadOnly(dbPath, candidate.sql, candidate.params ?? []);
    if (result.ok) {
      return Object.freeze({ ok: true, rows: result.rows });
    }
    if (result.reason === "sqlite-unavailable" || result.reason === "file-missing") {
      return Object.freeze({
        ok: false,
        rows: Object.freeze([]),
        unavailable: result.reason === "sqlite-unavailable",
      });
    }
  }
  return Object.freeze({ ok: false, rows: Object.freeze([]) });
}
