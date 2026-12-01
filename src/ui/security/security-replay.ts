import { redactText } from "../../core/redactor";
import {
  parseAllowlistFromMarkdown,
  type SecurityReplaySummary,
} from "../../core/security-rules";
import type { AllowlistRule } from "../../core/v2-types";
import { enInsights, type InsightsCatalog } from "../../i18n/locales/en/insights";
import { zhCNInsights } from "../../i18n/locales/zh-CN/insights";
import { createMessages, defineLocaleNamespace } from "../../i18n/resolver";
import type { Messages } from "../../i18n/types";
import type { BlockWriteQueue, JournalTextPort } from "../../workspace/block-write-queue";

const securityInsightsNamespace = defineLocaleNamespace("insights", enInsights, zhCNInsights);
type SecurityInsightsMessages = Messages<{ readonly insights: InsightsCatalog }>;

const DEFAULT_SAMPLE_ALLOWLIST: readonly AllowlistRule[] = Object.freeze([
  Object.freeze({ kind: "path", pattern: "out/", raw: "path:out/" }),
  Object.freeze({ kind: "cmd", pattern: "npm run build", raw: "cmd:npm run build" }),
]);

function extractExistingFrontmatterBlock(markdown?: string): string | undefined {
  if (!markdown) return undefined;
  const lines = markdown.split(/\r?\n/);
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return undefined;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") {
      return lines.slice(0, i + 1).join("\n");
    }
  }
  return undefined;
}

function buildDefaultFrontmatter(allowlist: readonly AllowlistRule[]): string {
  const rules = allowlist.length > 0 ? allowlist : DEFAULT_SAMPLE_ALLOWLIST;
  return [
    "---",
    "type: agent-security-audit",
    "allowlist:",
    ...rules.map((r) => `  - ${JSON.stringify(r.raw)}`),
    "---",
  ].join("\n");
}

/**
 * Renders `Agent Deck/安全审计.md` preserving any user-edited YAML frontmatter `allowlist`
 * and strictly redacting every incident snippet (`M16`).
 */
function formatLocalTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  const yyyy = String(d.getFullYear()).padStart(4, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function renderSecurityAuditMarkdown(
  summary: SecurityReplaySummary,
  existingMarkdown?: string,
  locale = "zh-CN",
): string {
  const messages = createMessages({
    locale,
    namespaces: { insights: securityInsightsNamespace },
  }) as unknown as SecurityInsightsMessages;
  const existingFm = extractExistingFrontmatterBlock(existingMarkdown);
  const parsedAllowlist = existingMarkdown ? parseAllowlistFromMarkdown(existingMarkdown) : [];
  const frontmatter = existingFm ?? buildDefaultFrontmatter(parsedAllowlist);
  const generatedLocal = formatLocalTimestamp(summary.generatedAtEpochMs);
  const activeFindings = summary.flaggedFindings.filter((f) => !f.allowlisted);

  const lines: string[] = [
    frontmatter,
    "",
    messages.t("insights", "security.reportTitle"),
    "",
    messages.t("insights", "security.reportOverview"),
    messages.t("insights", "security.reportGenerated", { ts: generatedLocal }),
    messages.t("insights", "security.reportWindow", { days: summary.windowDays }),
    messages.t("insights", "security.reportScanned", { count: summary.scannedSessions }),
    messages.t("insights", "security.reportReplayed", { count: summary.replayedToolCalls }),
    messages.t("insights", "security.reportFlagged", {
      total: activeFindings.length,
      high: summary.countsBySeverity.high,
      medium: summary.countsBySeverity.medium,
      low: summary.countsBySeverity.low,
    }),
    messages.t("insights", "security.reportAllowlisted", { count: summary.allowlistedCount }),
    messages.t("insights", "security.reportDenoised", { count: summary.denoisedCount }),
    "",
    messages.t("insights", "security.reportCategoryTitle"),
    "",
    messages.t("insights", "security.reportTableHeader"),
    "| --- | --- | --- | --- |",
  ];

  if (summary.countsByCategory.length === 0) {
    lines.push(messages.t("insights", "security.reportNoRiskRow"));
  } else {
    for (const row of summary.countsByCategory) {
      lines.push(`| \`${row.ruleId}\` | ${row.category} | ${row.severity.toUpperCase()} | ${row.count} |`);
    }
  }

  lines.push("", messages.t("insights", "security.reportSamplesTitle"), "");

  if (activeFindings.length === 0) {
    lines.push(messages.t("insights", "security.reportNoSamples"));
  } else {
    for (const finding of activeFindings.slice(0, 40)) {
      const ts = formatLocalTimestamp(finding.timestampEpochMs);
      const safeSnippet = redactText(finding.redactedSnippet).replaceAll("|", "\\|").replaceAll("\n", " ");
      lines.push(
        `- **[${finding.severity.toUpperCase()}] ${finding.category}** (\`${finding.provider}\` · \`${finding.sessionId}\` · ${ts})`,
        `  - \`${safeSnippet}\``,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Atomically writes or updates `Agent Deck/安全审计.md` via `BlockWriteQueue`,
 * preserving user-edited frontmatter `allowlist` rules.
 */
export async function writeSecurityAuditReport(
  queue: BlockWriteQueue,
  port: JournalTextPort,
  auditNotePath: string,
  summary: SecurityReplaySummary,
  locale = "zh-CN",
): Promise<Readonly<{ readonly ok: boolean; readonly path: string; readonly allowlistCount: number }>> {
  return queue.enqueue(auditNotePath, async () => {
    const existing = await port.read(auditNotePath);
    const nextMarkdown = renderSecurityAuditMarkdown(summary, existing, locale);
    const allowlistCount = parseAllowlistFromMarkdown(nextMarkdown).length;
    if (existing === undefined) {
      if (!port.create) {
        return Object.freeze({ ok: false, path: auditNotePath, allowlistCount });
      }
      const res = await port.create(auditNotePath, nextMarkdown);
      return Object.freeze({ ok: res.ok, path: auditNotePath, allowlistCount });
    }
    const res = await port.write(auditNotePath, existing, nextMarkdown);
    return Object.freeze({ ok: res.ok, path: auditNotePath, allowlistCount });
  });
}
