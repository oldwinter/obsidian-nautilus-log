import { Modal, type App } from "obsidian";
import type { MemoryHealthReport } from "../../core/dreaming-engine";
import type { MemoryEntry, MemoryState } from "../../core/v2-types";
import { enInsights, type InsightsCatalog } from "../../i18n/locales/en/insights";
import { zhCNInsights } from "../../i18n/locales/zh-CN/insights";
import { createMessages, defineLocaleNamespace } from "../../i18n/resolver";
import type { Messages } from "../../i18n/types";

export const insightsNamespace = defineLocaleNamespace("insights", enInsights, zhCNInsights);
export type InsightsMessages = Messages<{ readonly insights: InsightsCatalog }>;

export interface MemoryReviewModalMountOptions {
  readonly items: readonly MemoryEntry[];
  readonly locale?: string;
  readonly onDecision: (
    entry: MemoryEntry,
    decision: Exclude<MemoryState, "待审阅">,
  ) => void | Promise<void>;
  readonly onJumpToSource?: (sourceLink: string) => void | Promise<void>;
  readonly onComplete?: () => void;
}

/**
 * Pure DOM surface for the Dreaming 2.0 Memory Review Modal (`M14`):
 * - Header: `记忆审阅 X/N`
 * - `<type> · <date>` badge row
 * - Memory statement & clickable `来源: [[...]]` jump link
 * - Decision selector (`确认（有效）` / `拒绝（永久抑制）` / `标记为已被替代`) + helper text
 * - `[保存并下一条]` and `[跳过]`
 */
function stripDuplicateLeadingHeading(title: string, body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const normalizedTitle = title.trim().toLowerCase();
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
  const first = lines[0]?.trim() ?? "";
  if (first.startsWith("#")) {
    const headingText = first.replace(/^#+\s*/, "").trim().toLowerCase();
    if (headingText === normalizedTitle) {
      lines.shift();
      while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
    }
  }
  return lines.join("\n").trim();
}

export function mountMemoryReviewModalContent(
  container: HTMLElement,
  options: MemoryReviewModalMountOptions,
): Readonly<{ destroy(): void }> {
  const doc = container.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { insights: insightsNamespace },
  }) as unknown as InsightsMessages;

  let index = 0;
  let busy = false;
  let destroyed = false;
  container.classList.add("spiral-day-memory-review");

  const helperKeyFor = (
    decision: Exclude<MemoryState, "待审阅">,
  ): "dreaming.helperValid" | "dreaming.helperReject" | "dreaming.helperSuperseded" => {
    if (decision === "拒绝") return "dreaming.helperReject";
    if (decision === "已被替代") return "dreaming.helperSuperseded";
    return "dreaming.helperValid";
  };

  const render = (): void => {
    container.replaceChildren();
    if (options.items.length === 0 || index >= options.items.length) {
      const empty = doc.createElement("p");
      empty.className = "spiral-day-memory-review__empty";
      empty.textContent = messages.t("insights", "dreaming.empty");
      container.append(empty);
      return;
    }

    const item = options.items[index]!;
    const header = doc.createElement("h2");
    header.className = "spiral-day-memory-review__title";
    header.textContent = messages.t("insights", "dreaming.reviewTitle", {
      current: index + 1,
      total: options.items.length,
    });
    container.append(header);

    const meta = doc.createElement("div");
    meta.className = "spiral-day-memory-review__meta";
    meta.textContent = `${item.type} · ${item.date || messages.t("insights", "dreaming.todayFallback")}${item.project ? ` · [[${item.project}]]` : ""}`;
    container.append(meta);

    const card = doc.createElement("div");
    card.className = "spiral-day-memory-review__statement";
    const statementTitle = doc.createElement("strong");
    statementTitle.textContent = item.title;
    card.append(statementTitle);
    const cleanedBody = stripDuplicateLeadingHeading(item.title, item.body);
    const paragraphs = cleanedBody.split(/\n{2,}/).filter((p) => p.trim().length > 0);
    if (paragraphs.length === 0) {
      const p = doc.createElement("p");
      p.textContent = item.body;
      card.append(p);
    } else {
      for (const para of paragraphs) {
        const p = doc.createElement("p");
        p.textContent = para.trim();
        card.append(p);
      }
    }
    container.append(card);

    if (item.sourceLink) {
      const sourceRow = doc.createElement("div");
      sourceRow.className = "spiral-day-memory-review__source";
      const label = doc.createElement("span");
      label.textContent = `${messages.t("insights", "dreaming.sourceLabel")}: `;
      const linkBtn = doc.createElement("button");
      linkBtn.type = "button";
      linkBtn.className = "spiral-day-memory-review__source-btn";
      linkBtn.dataset.memoryAction = "jump-source";
      linkBtn.textContent = item.sourceLink;
      linkBtn.addEventListener("click", () => {
        void options.onJumpToSource?.(item.sourceLink!);
      });
      sourceRow.append(label, linkBtn);
      container.append(sourceRow);
    }

    const helper = doc.createElement("p");
    helper.className = "spiral-day-memory-review__helper";
    helper.textContent = messages.t("insights", "dreaming.helperValid");
    container.append(helper);

    const actions = doc.createElement("div");
    actions.className = "spiral-day-memory-review__actions";

    const commitDecision = (chosen: Exclude<MemoryState, "待审阅">): void => {
      if (busy || destroyed) return;
      busy = true;
      void Promise.resolve(options.onDecision(item, chosen))
        .then(() => {
          busy = false;
          if (destroyed) return;
          index += 1;
          if (index >= options.items.length) options.onComplete?.();
          render();
        })
        .catch(() => {
          busy = false;
        });
    };

    const triageDefs: readonly [
      Exclude<MemoryState, "待审阅">,
      "dreaming.decisionValid" | "dreaming.decisionReject" | "dreaming.decisionSuperseded",
      string,
    ][] = [
      ["有效", "dreaming.decisionValid", "spiral-day-memory-review__btn spiral-day-memory-review__btn--primary mod-cta"],
      ["拒绝", "dreaming.decisionReject", "spiral-day-memory-review__btn spiral-day-memory-review__btn--danger"],
      ["已被替代", "dreaming.decisionSuperseded", "spiral-day-memory-review__btn"],
    ];

    for (const [val, key, cls] of triageDefs) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = cls;
      btn.dataset.memoryAction = "decide";
      btn.dataset.memoryDecision = val;
      btn.textContent = messages.t("insights", key);
      btn.addEventListener("mouseenter", () => {
        helper.textContent = messages.t("insights", helperKeyFor(val));
      });
      btn.addEventListener("focus", () => {
        helper.textContent = messages.t("insights", helperKeyFor(val));
      });
      btn.addEventListener("click", () => commitDecision(val));
      actions.append(btn);
    }

    const skipBtn = doc.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "spiral-day-memory-review__btn spiral-day-memory-review__btn--subtle";
    skipBtn.dataset.memoryAction = "skip";
    skipBtn.textContent = messages.t("insights", "dreaming.skip");
    skipBtn.addEventListener("click", () => {
      if (busy || destroyed) return;
      index += 1;
      if (index >= options.items.length) options.onComplete?.();
      render();
    });
    actions.append(skipBtn);
    container.append(actions);
  };

  render();

  return Object.freeze({
    destroy() {
      destroyed = true;
      container.replaceChildren();
      container.classList.remove("spiral-day-memory-review");
    },
  });
}

export class MemoryReviewModal extends Modal {
  readonly #options: MemoryReviewModalMountOptions;
  #handle: Readonly<{ destroy(): void }> | undefined;

  constructor(app: App, options: MemoryReviewModalMountOptions) {
    super(app);
    this.#options = options;
  }

  override onOpen(): void {
    this.#handle = mountMemoryReviewModalContent(this.contentEl, {
      ...this.#options,
      onComplete: () => {
        this.#options.onComplete?.();
        this.close();
      },
    });
  }

  override onClose(): void {
    this.#handle?.destroy();
    this.#handle = undefined;
  }
}

export interface MemoryHealthModalMountOptions {
  readonly report: MemoryHealthReport;
  readonly locale?: string;
  readonly onOpenMemory?: (path: string) => void | Promise<void>;
}

/**
 * Pure DOM renderer for the Memory Health Check Modal (`Memory: 健康检查`).
 */
export function mountMemoryHealthModalContent(
  container: HTMLElement,
  options: MemoryHealthModalMountOptions,
): Readonly<{ destroy(): void }> {
  const doc = container.ownerDocument;
  const messages = createMessages({
    locale: options.locale ?? "zh-CN",
    namespaces: { insights: insightsNamespace },
  }) as unknown as InsightsMessages;

  container.replaceChildren();
  container.classList.add("spiral-day-memory-health");

  const title = doc.createElement("h2");
  title.textContent = messages.t("insights", "dreaming.healthTitle");
  container.append(title);

  const summary = doc.createElement("p");
  summary.className = "spiral-day-memory-health__summary";
  summary.textContent = messages.t("insights", "dreaming.healthSummary", {
    total: options.report.totalMemories,
    valid: options.report.validCount,
    pending: options.report.pendingCount,
    issues: options.report.issues.length,
  });
  container.append(summary);

  if (options.report.issues.length === 0) {
    const clean = doc.createElement("p");
    clean.className = "spiral-day-memory-health__clean";
    clean.textContent = messages.t("insights", "dreaming.healthAllClean");
    container.append(clean);
  } else {
    const list = doc.createElement("ul");
    list.className = "spiral-day-memory-health__list";
    for (const issue of options.report.issues) {
      const li = doc.createElement("li");
      li.className = "spiral-day-memory-health__item";
      li.dataset.issueKind = issue.kind;

      const info = doc.createElement("div");
      info.className = "spiral-day-memory-health__item-info";
      const strong = doc.createElement("strong");
      strong.textContent = issue.title;
      const detail = doc.createElement("span");
      detail.textContent = issue.detail;
      info.append(strong, detail);
      li.append(info);

      if (options.onOpenMemory) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "spiral-day-memory-health__jump-btn";
        btn.dataset.healthJump = issue.memoryPath;
        btn.textContent = messages.t("insights", "dreaming.jumpSource");
        btn.addEventListener("click", () => void options.onOpenMemory?.(issue.memoryPath));
        li.append(btn);
      }
      list.append(li);
    }
    container.append(list);
  }

  return Object.freeze({
    destroy() {
      container.replaceChildren();
      container.classList.remove("spiral-day-memory-health");
    },
  });
}

export class MemoryHealthModal extends Modal {
  readonly #options: MemoryHealthModalMountOptions;
  #handle: Readonly<{ destroy(): void }> | undefined;

  constructor(app: App, options: MemoryHealthModalMountOptions) {
    super(app);
    this.#options = options;
  }

  override onOpen(): void {
    this.#handle = mountMemoryHealthModalContent(this.contentEl, this.#options);
  }

  override onClose(): void {
    this.#handle?.destroy();
    this.#handle = undefined;
  }
}
