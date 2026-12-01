import { redactText } from "../../core/redactor";
import {
  parseAllowlistFromMarkdown,
  type SecurityReplaySummary,
} from "../../core/security-rules";
import type { AllowlistRule } from "../../core/v2-types";
import type { BlockWriteQueue, JournalTextPort } from "../../workspace/block-write-queue";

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
): string {
  const existingFm = extractExistingFrontmatterBlock(existingMarkdown);
  const parsedAllowlist = existingMarkdown ? parseAllowlistFromMarkdown(existingMarkdown) : [];
  const frontmatter = existingFm ?? buildDefaultFrontmatter(parsedAllowlist);
  const generatedLocal = formatLocalTimestamp(summary.generatedAtEpochMs);
  const activeFindings = summary.flaggedFindings.filter((f) => !f.allowlisted);

  const lines: string[] = [
    frontmatter,
    "",
    "# Agent 安全审计报告",
    "",
    "> [!info] 安全回放概览",
    `> - **生成时间**：${generatedLocal}`,
    `> - **统计窗口**：最近 ${summary.windowDays} 天`,
    `> - **已扫描会话**：${summary.scannedSessions}`,
    `> - **回放工具调用**：${summary.replayedToolCalls}`,
    `> - **命中风险**：${activeFindings.length}（高危 ${summary.countsBySeverity.high} · 中危 ${summary.countsBySeverity.medium} · 低危 ${summary.countsBySeverity.low}）`,
    `> - **白名单已放行**：${summary.allowlistedCount}`,
    `> - **已降噪临时/构建目录**：${summary.denoisedCount}`,
    "",
    "## 风险类别汇总",
    "",
    "| 规则 ID | 风险类别 | 级别 | 命中次数 |",
    "| --- | --- | --- | --- |",
  ];

  if (summary.countsByCategory.length === 0) {
    lines.push("| — | 未发现未放行风险 | — | 0 |");
  } else {
    for (const row of summary.countsByCategory) {
      lines.push(`| \`${row.ruleId}\` | ${row.category} | ${row.severity.toUpperCase()} | ${row.count} |`);
    }
  }

  lines.push("", "## 风险事件样本（已严格脱敏）", "");

  if (activeFindings.length === 0) {
    lines.push("本窗口内无未放行的风险事件。");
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
): Promise<Readonly<{ readonly ok: boolean; readonly path: string; readonly allowlistCount: number }>> {
  return queue.enqueue(auditNotePath, async () => {
    const existing = await port.read(auditNotePath);
    const nextMarkdown = renderSecurityAuditMarkdown(summary, existing);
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
