import {
  isV2TaskStatus,
  parseInlineProgress,
  parsePriorityToken,
} from "./task-state";
import type {
  AgentMention,
  AgentProviderId,
  AnswerBlock,
  EffortLevel,
  InlineProgressInfo,
  JournalConclusionRecord,
  JournalRoundRecord,
  MemoryBacklink,
  MirrorRef,
  QuestionBlock,
  SessionLinkRef,
  TaskPriority,
  TimingBlock,
  V2TaskStatus,
} from "./v2-types";

const PROVIDER_ALIASES: Readonly<Record<string, AgentProviderId>> = Object.freeze({
  claude: "claude",
  "claude-code": "claude",
  "claude code": "claude",
  claudecode: "claude",
  codex: "codex",
  agy: "antigravity",
  antigravity: "antigravity",
  cursor: "cursor",
  gemini: "gemini-cli",
  "gemini-cli": "gemini-cli",
  "gemini cli": "gemini-cli",
  opencode: "opencode",
  hermes: "hermes",
  grok: "grok-bot",
  "grok-bot": "grok-bot",
  "grok bot": "grok-bot",
  t3: "t3-code",
  "t3-code": "t3-code",
  "t3 code": "t3-code",
  muse: "muse",
  dsh: "deepseek-harness",
  deepseek: "deepseek-harness",
  "deepseek-harness": "deepseek-harness",
  "deepseek harness": "deepseek-harness",
  mcode: "minimax-code",
  minimax: "minimax-code",
  "minimax-code": "minimax-code",
  "minimax code": "minimax-code",
  qwen: "qwenwork",
  qwenwork: "qwenwork",
  qoder: "qoder",
  workbuddy: "workbuddy",
  kimi: "kimi-code",
  "kimi-code": "kimi-code",
  "kimi code": "kimi-code",
  doubao: "doubao-work",
  "doubao-work": "doubao-work",
  "doubao work": "doubao-work",
  teleagent: "teleagent",
  cindy: "cindy",
  orca: "orca",
  trae: "trae",
});

const VALID_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);

const CIRCLED_NUMBERS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";

export function normalizeProviderId(raw: string): AgentProviderId {
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith("acp:")) return lower as AgentProviderId;
  const hyphenated = lower.replace(/\s+/g, "-");
  return PROVIDER_ALIASES[lower] ?? PROVIDER_ALIASES[hyphenated] ?? (`acp:${lower}` as AgentProviderId);
}

export function parseClockMinutes(hourStr: string, minuteStr: string): number | undefined {
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minuteStr, 10);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return undefined;
  }
  if (hour === 24 && minute === 0) return 1440;
  if (hour < 0 || hour > 23) return undefined;
  return hour * 60 + minute;
}

const EMPTY_WIKI_LINKS = Object.freeze({
  projectLinks: Object.freeze([] as readonly string[]),
  skillLinks: Object.freeze([] as readonly string[]),
});

export function parseV2TimeRange(text: string): Readonly<{
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly rawText: string;
}> | undefined {
  if (!text.includes(":")) return undefined;
  const match = /(?:^|\s)(([0-9]{1,2}):([0-9]{2})\s*[-–]\s*([0-9]{1,2}):([0-9]{2}))(?=\s|$)/.exec(
    text,
  );
  if (!match) return undefined;
  const startMinutes = parseClockMinutes(match[2]!, match[3]!);
  const endMinutes = parseClockMinutes(match[4]!, match[5]!);
  if (startMinutes === undefined || endMinutes === undefined) return undefined;
  return Object.freeze({
    startMinutes,
    endMinutes,
    rawText: match[1]!,
  });
}

export function parseV2DurationMinutes(text: string): Readonly<{
  readonly minutes: number;
  readonly rawText: string;
}> | undefined {
  // Supports `45m`, `30min`, `30mins`, `30分`, `30分钟`, `1.5h`, `2h`, `1h30m`
  // Explicitly excludes standalone uppercase `M` (e.g. "2M rows" must NOT parse as 2 minutes).
  const match =
    /(?:^|\s)([0-9]+(?:\.[0-9]+)?[hH](?:[0-9]+(?:m|mins?|[mM][iI][nN][sS]?|分钟?))?|[0-9]+(?:m|mins?|[mM][iI][nN][sS]?|分钟?))(?=\s|$)/.exec(
      text,
    );
  if (!match?.[1]) return undefined;
  const raw = match[1];
  const hourMinMatch = /^([0-9]+(?:\.[0-9]+)?)[hH](?:([0-9]+)(?:m|mins?|[mM][iI][nN][sS]?|分钟?))?$/.exec(raw);
  if (hourMinMatch) {
    const hours = Number.parseFloat(hourMinMatch[1]!);
    const extraMins = hourMinMatch[2] ? Number.parseInt(hourMinMatch[2], 10) : 0;
    const total = Math.round(hours * 60) + extraMins;
    if (!Number.isFinite(total) || total < 0) return undefined;
    return Object.freeze({ minutes: total, rawText: raw });
  }
  const minMatch = /^([0-9]+)(?:m|mins?|[mM][iI][nN][sS]?|分钟?)$/.exec(raw);
  if (minMatch) {
    return Object.freeze({ minutes: Number.parseInt(minMatch[1]!, 10), rawText: raw });
  }
  return undefined;
}

export function parseAgentMention(text: string): AgentMention | undefined {
  if (!text.includes("@")) return undefined;
  // Strip inline code spans before scanning for @mentions
  const cleaned = text.includes("`") ? text.replace(/`[^`]*`/g, " ") : text;
  const match = /(?:^|\s)(@([a-zA-Z][a-zA-Z0-9_-]*)(?:\/([a-zA-Z0-9._-]+)(?:\/([a-zA-Z0-9_-]+))?)?)(?=\s|$|[.,，。；;])/.exec(
    cleaned,
  );
  if (!match?.[1] || !match[2]) return undefined;
  const rawProvider = match[2];
  const provider = normalizeProviderId(rawProvider);
  const model = match[3];
  const rawEffort = match[4]?.toLowerCase();
  const effort = rawEffort && VALID_EFFORTS.has(rawEffort)
    ? (rawEffort as EffortLevel)
    : undefined;
  return Object.freeze({
    provider,
    rawProvider,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    rawText: match[1],
  });
}

export function parseWikiLinks(text: string): Readonly<{
  readonly projectLinks: readonly string[];
  readonly skillLinks: readonly string[];
}> {
  if (!text.includes("[[")) return EMPTY_WIKI_LINKS;
  const projectLinks: string[] = [];
  const skillLinks: string[] = [];
  const cleaned = text.includes("`") ? text.replace(/`[^`]*`/g, " ") : text;
  const pattern = /(?<!!)\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(cleaned)) !== null) {
    const target = match[1]!.trim();
    if (!target) continue;
    if (/^(?:技能|skills?)\//i.test(target)) {
      if (!skillLinks.includes(target)) skillLinks.push(target);
    } else if (!/^(?:记忆|memory)\//i.test(target)) {
      if (!projectLinks.includes(target)) projectLinks.push(target);
    }
  }
  return Object.freeze({
    projectLinks: Object.freeze(projectLinks),
    skillLinks: Object.freeze(skillLinks),
  });
}

export function parseTerminalBlockId(line: string): Readonly<{
  readonly blockId?: string;
  readonly withoutBlockId: string;
}> {
  const trimmedRight = line.replace(/[ \t]+$/, "");
  if (!trimmedRight.includes("^")) {
    return Object.freeze({ withoutBlockId: trimmedRight });
  }
  const match = /[ \t]+\^([A-Za-z0-9-]+)$/.exec(trimmedRight);
  if (!match?.[1]) {
    return Object.freeze({ withoutBlockId: trimmedRight });
  }
  return Object.freeze({
    blockId: match[1],
    withoutBlockId: trimmedRight.slice(0, match.index),
  });
}

export function parseMirrorEmbed(line: string, lineNumber: number): MirrorRef | undefined {
  const match = /^[ \t]*[-+*][ \t]+(!\[\[([^\]#|]+)#\^([A-Za-z0-9-]+)(?:\|[^\]]+)?\]\])[ \t]*$/.exec(
    line,
  );
  if (!match) return undefined;
  return Object.freeze({
    rawEmbed: match[1]!,
    targetNote: match[2]!.trim(),
    targetBlockId: match[3]!,
    lineNumber,
  });
}

function splitMiddleDotSegments(text: string): string[] {
  const parts: string[] = [];
  let bracketDepth = 0;
  let parenDepth = 0;
  let inCode = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "`") {
      inCode = !inCode;
    } else if (!inCode) {
      if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "·" && bracketDepth === 0 && parenDepth === 0) {
        parts.push(text.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

function parseTokenSegment(segment: string): Readonly<{ readonly text: string; readonly tokens: number }> | undefined {
  const scaled = /^([0-9]+(?:\.[0-9]+)?)[ \t]*([kKmMbB])(?:[ \t]*tok(?:ens?)?)?$/.exec(segment);
  if (scaled?.[1] && scaled[2]) {
    const num = Number.parseFloat(scaled[1]);
    const unit = scaled[2].toLowerCase();
    const multiplier = unit === "b" ? 1_000_000_000 : unit === "m" ? 1_000_000 : 1_000;
    const tokens = Math.round(num * multiplier);
    if (Number.isFinite(tokens) && tokens >= 0) {
      return Object.freeze({ text: segment, tokens });
    }
  }
  const plain = /^([0-9]+)[ \t]*tok(?:ens?)?$/i.exec(segment);
  if (plain?.[1]) {
    const tokens = Number.parseInt(plain[1], 10);
    if (Number.isFinite(tokens) && tokens >= 0) {
      return Object.freeze({ text: segment, tokens });
    }
  }
  return undefined;
}

function parseMarkdownSessionLink(
  label: string,
  uri: string,
  lineNumber: number,
  rawLine: string,
): SessionLinkRef {
  const uriSession = /^agent-deck:\/\/session\/([^/]+)\/([^/?#]+)/i.exec(uri);
  const querySession = /[?&]session=([^&#]+)/i.exec(uri);
  const queryProvider = /[?&]provider=([^&#]+)/i.exec(uri);
  const labelPrefix = /^([^:：]+)[:：]/.exec(label);
  const labelLeadingWord = /^([A-Za-z][A-Za-z0-9_-]*)\b/.exec(label);
  const knownLabelWord = labelLeadingWord?.[1] && PROVIDER_ALIASES[labelLeadingWord[1].toLowerCase()]
    ? labelLeadingWord[1]
    : undefined;
  const isSubagent = /^(?:子代理|subagent)(?:$|[:：\s`])/i.test(label);
  const provider = normalizeProviderId(
    uriSession?.[1]
      ?? queryProvider?.[1]
      ?? (!isSubagent ? labelPrefix?.[1] : undefined)
      ?? knownLabelWord
      ?? (isSubagent ? "acp:subagent" : "acp:custom"),
  );
  const sessionId = uriSession?.[2] ?? querySession?.[1];
  return Object.freeze({
    provider,
    label,
    uri,
    ...(sessionId ? { sessionId } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    lineNumber,
    rawLine,
  });
}

export function parseTimingChild(line: string, lineNumber: number): TimingBlock | undefined {
  // `- ⏱ 19:45–20:38 · 共 53m`
  // `- ⏱ 19:50–20:40 · 共 50m · 734k tok · [Claude](agent-deck://session/claude/s1)`
  // `- ⏱ 19:50–20:40 · 共 5m · 子代理 `a1b2c3``
  const match =
    /^[ \t]*[-+*][ \t]+⏱[ \t]*([0-9]{1,2}):([0-9]{2})[ \t]*[-–][ \t]*([0-9]{1,2}):([0-9]{2})(?:[ \t]*·[ \t]*(.+?))?[ \t]*$/.exec(
      line,
    );
  if (!match) return undefined;
  const startMinutes = parseClockMinutes(match[1]!, match[2]!);
  const endMinutes = parseClockMinutes(match[3]!, match[4]!);
  if (startMinutes === undefined || endMinutes === undefined) return undefined;

  let explicitDuration: number | undefined;
  let tokensText: string | undefined;
  let tokens: number | undefined;
  let sessionLink: SessionLinkRef | undefined;
  let subagentId: string | undefined;

  const trailing = match[5];
  if (trailing) {
    const segments = splitMiddleDotSegments(trailing);
    for (const seg of segments) {
      const durMatch = /^(?:共|total)[ \t]*(?:([0-9]+)h)?(?:([0-9]+)m)?$/i.exec(seg);
      if (durMatch && (durMatch[1] || durMatch[2])) {
        explicitDuration = (durMatch[1] ? Number.parseInt(durMatch[1], 10) * 60 : 0)
          + (durMatch[2] ? Number.parseInt(durMatch[2], 10) : 0);
        continue;
      }

      if (subagentId === undefined) {
        const subMatch = /^(?:子代理|Subagent)[:：]?[ \t]+`([^`\s]+)`$/i.exec(seg);
        if (subMatch?.[1]) {
          subagentId = subMatch[1];
          continue;
        }
      }

      if (sessionLink === undefined) {
        const linkMatch = /^\[(.+)\]\(([^)\s]+)\)$/.exec(seg);
        if (linkMatch?.[1] && linkMatch[2]) {
          sessionLink = parseMarkdownSessionLink(
            linkMatch[1].trim(),
            linkMatch[2].trim(),
            lineNumber,
            line,
          );
          continue;
        }
      }

      if (tokensText === undefined) {
        const parsedTokens = parseTokenSegment(seg);
        if (parsedTokens) {
          tokensText = parsedTokens.text;
          tokens = parsedTokens.tokens;
          continue;
        }
      }
    }
  }

  const durationMinutes =
    explicitDuration !== undefined
      ? explicitDuration
      : endMinutes >= startMinutes
        ? endMinutes - startMinutes
        : 1440 - startMinutes + endMinutes;

  return Object.freeze({
    startMinutes,
    endMinutes,
    durationMinutes,
    ...(tokensText !== undefined ? { tokensText } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(sessionLink !== undefined ? { sessionLink } : {}),
    ...(subagentId !== undefined ? { subagentId } : {}),
    lineNumber,
    rawLine: line,
  });
}

export function parseSessionLinkChild(line: string, lineNumber: number): SessionLinkRef | undefined {
  // `- 🔗 [Claude: 给读书笔记 App 加全文搜索](agent-deck://session/claude/sess_xxx)`
  // `- 🔗 [Codex 会话](obsidian://spiral-day?session=ses_123)`
  const linkMatch =
    /^[ \t]*[-+*][ \t]+🔗[ \t]+\[(.+)\]\(([^)\s]+)\)[ \t]*$/.exec(line);
  if (linkMatch) {
    return parseMarkdownSessionLink(linkMatch[1]!.trim(), linkMatch[2]!.trim(), lineNumber, line);
  }

  // Subagent shorthand: `- 🔗 子代理 `abc123`` or `- 🔗 Subagent `abc123``
  const subagentMatch =
    /^[ \t]*[-+*][ \t]+🔗[ \t]+(子代理|Subagent)[:：]?[ \t]+`([^`\s]+)`(?:[ \t]*·[ \t]*(.+?))?[ \t]*$/i.exec(
      line,
    );
  if (subagentMatch?.[1] && subagentMatch[2]) {
    const prefix = subagentMatch[1];
    const shortId = subagentMatch[2];
    const trailing = subagentMatch[3]?.trim();
    let provider: AgentProviderId = "acp:subagent";
    let uri = "";
    if (trailing) {
      const trailingLink = /^\[(.+)\]\(([^)\s]+)\)$/.exec(trailing);
      if (trailingLink?.[1] && trailingLink[2]) {
        const parsedLink = parseMarkdownSessionLink(
          trailingLink[1].trim(),
          trailingLink[2].trim(),
          lineNumber,
          line,
        );
        provider = parsedLink.provider;
        uri = parsedLink.uri;
      } else if (PROVIDER_ALIASES[trailing.toLowerCase()]) {
        provider = normalizeProviderId(trailing);
      }
    }
    return Object.freeze({
      provider,
      label: `${prefix} ${shortId}`,
      uri,
      sessionId: shortId,
      isSubagent: true,
      lineNumber,
      rawLine: line,
    });
  }

  // Plain text fallback: `- 🔗 Claude: Title`
  const plainMatch = /^[ \t]*[-+*][ \t]+🔗[ \t]+([^:：]+)[:：][ \t]*(.+?)[ \t]*$/.exec(line);
  if (plainMatch) {
    const provider = normalizeProviderId(plainMatch[1]!);
    return Object.freeze({
      provider,
      label: `${plainMatch[1]!.trim()}: ${plainMatch[2]!.trim()}`,
      uri: "",
      lineNumber,
      rawLine: line,
    });
  }
  return undefined;
}

export function parseConclusionChild(
  line: string,
  lineNumber: number,
): JournalConclusionRecord | undefined {
  // `- 💬 已实现倒排索引并补充单测`
  // `- 💬 [Claude] 完成全文搜索索引 42k tok 📌`
  const match = /^[ \t]*[-+*][ \t]+💬[ \t]*(.+)$/.exec(line);
  if (!match?.[1]) return undefined;

  const { withoutBlockId } = parseTerminalBlockId(match[1]);
  let body = withoutBlockId.trim();
  if (!body) return undefined;

  const trailingPinRe = /(?:^|[ \t]+)📌$/;
  let pinned = false;
  if (trailingPinRe.test(body)) {
    pinned = true;
    body = body.replace(trailingPinRe, "").trim();
  }

  const offloadLinkRe = /(?:\s*·\s*\[\[[^\]]+\]\])+$/;
  body = body.replace(offloadLinkRe, "").trim();

  let tokens: number | undefined;
  const tokenMatch = /(?:(?:\s*·)?\s+)([0-9]+(?:\.[0-9]+)?)([kKmM])(?:\s*tok(?:ens?)?)?$/.exec(body);
  if (tokenMatch) {
    const num = Number.parseFloat(tokenMatch[1]!);
    const unit = tokenMatch[2]!.toLowerCase();
    tokens = Math.round(num * (unit === "m" ? 1_000_000 : 1_000));
    body = body.slice(0, tokenMatch.index).trim();
  }

  body = body.replace(offloadLinkRe, "").trim();
  if (!pinned && trailingPinRe.test(body)) {
    pinned = true;
    body = body.replace(trailingPinRe, "").trim();
  }

  let provider: AgentProviderId | undefined;
  const providerBadge = /^\[([^\]]+)\]\s+/.exec(body);
  if (providerBadge?.[1]) {
    provider = normalizeProviderId(providerBadge[1]);
    body = body.slice(providerBadge[0].length).trim();
  }

  if (!body) return undefined;

  return Object.freeze({
    summary: body,
    ...(provider ? { provider } : {}),
    pinned,
    ...(tokens !== undefined ? { tokens } : {}),
    lineNumber,
    rawLine: line,
  });
}

export function parseStructuredRoundChild(
  line: string,
  lineNumber: number,
): JournalRoundRecord | undefined {
  // `- ① **任务**：梳理 indexer；**结论**：定位 3 处边界 📌`
  // `- ① [Claude] **任务**：深度输出；**结论**：完成 · [[Agent Deck/长回复/...|查看完整回复]] 200k tok`
  const match =
    /^[ \t]*[-+*][ \t]+([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|#[0-9]{1,4})[ \t]+(.+)$/.exec(
      line,
    );
  if (!match) return undefined;
  const marker = match[1]!;
  const roundNumber = marker.startsWith("#")
    ? Number.parseInt(marker.slice(1), 10)
    : CIRCLED_NUMBERS.indexOf(marker) + 1;
  if (!Number.isInteger(roundNumber) || roundNumber <= 0) return undefined;

  const { withoutBlockId } = parseTerminalBlockId(match[2]!);
  let body = withoutBlockId.trim();
  const trailingPinRe = /(?:^|[ \t]+)📌$/;
  let pinned = false;
  if (trailingPinRe.test(body)) {
    pinned = true;
    body = body.replace(trailingPinRe, "").trim();
  }

  // Strip optional trailing offload wikilink(s) before AND/OR after token suffix
  const offloadLinkRe = /(?:\s*·\s*\[\[[^\]]+\]\])+$/;
  body = body.replace(offloadLinkRe, "").trim();

  // Optional token suffix like `540k`, `1.2M tok`, `· 12.5k tok`
  let tokens: number | undefined;
  const tokenMatch = /(?:(?:\s*·)?\s+)([0-9]+(?:\.[0-9]+)?)([kKmM])(?:\s*tok(?:ens?)?)?$/.exec(body);
  if (tokenMatch) {
    const num = Number.parseFloat(tokenMatch[1]!);
    const unit = tokenMatch[2]!.toLowerCase();
    tokens = Math.round(num * (unit === "m" ? 1_000_000 : 1_000));
    body = body.slice(0, tokenMatch.index).trim();
  }

  // Strip offload wikilink if it appeared immediately before the token suffix
  body = body.replace(offloadLinkRe, "").trim();

  // Support trailing `📌` placed immediately before token suffix or offload link (e.g. `... 📌 320k`)
  if (!pinned && trailingPinRe.test(body)) {
    pinned = true;
    body = body.replace(trailingPinRe, "").trim();
  }

  // Optional leading `[Provider]` badge emitted in detailed or multi-agent rounds
  let provider: AgentProviderId | undefined;
  const providerBadge = /^\[([^\]]+)\]\s+/.exec(body);
  if (providerBadge?.[1]) {
    provider = normalizeProviderId(providerBadge[1]);
    body = body.slice(providerBadge[0].length).trim();
  }

  const structured =
    /^\*\*(?:任务|Task)\*\*[：:]\s*(.+?)[；;]\s*\*\*(?:结论|Conclusion|Result)\*\*[：:]\s*(.+)$/i.exec(
      body,
    );
  let taskSummary: string;
  let conclusion: string;
  if (structured) {
    taskSummary = structured[1]!.trim();
    conclusion = structured[2]!.trim();
  } else {
    const splitMatch = /^(.+?)\s*(?:[；;]|—|→)\s*(.+)$/.exec(body);
    if (splitMatch?.[1] && splitMatch[2]) {
      taskSummary = splitMatch[1].trim();
      conclusion = splitMatch[2].trim();
    } else {
      taskSummary = body;
      conclusion = body;
    }
  }

  return Object.freeze({
    roundNumber,
    ...(provider ? { provider } : {}),
    taskSummary,
    conclusion,
    pinned,
    ...(tokens !== undefined ? { tokens } : {}),
    lineNumber,
    rawLine: line,
  });
}

export function extractQuickOptions(question: string): readonly string[] {
  // Detect parenthesized slash-separated choices: "(A: 内存 / B: 落盘)" or "（方案A / 方案B）"
  const parenMatch = /[（(]([^）)]+\/[^）)]+)[）)]/.exec(question);
  if (parenMatch?.[1]) {
    const parts = parenMatch[1]
      .split(/\s*\/\s*/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length >= 2) return Object.freeze(parts);
  }
  // Detect "选 A 还是 B？" / "A 还是 B?" / "A or B?"
  const cnMatch = /(?:选|用|使用|优先|改为)?\s*([A-Za-z0-9\u4e00-\u9fff._+-]{1,24})\s*还是\s*([A-Za-z0-9\u4e00-\u9fff._+-]{1,24})/.exec(
    question,
  );
  if (cnMatch?.[1] && cnMatch[2]) {
    return Object.freeze([cnMatch[1].trim(), cnMatch[2].trim()]);
  }
  const enMatch = /\b([A-Za-z0-9._+-]{2,24})\s+or\s+([A-Za-z0-9._+-]{2,24})\s*\??/i.exec(
    question,
  );
  if (enMatch?.[1] && enMatch[2]) {
    return Object.freeze([enMatch[1].trim(), enMatch[2].trim()]);
  }
  return Object.freeze([]);
}

export function parseQuestionChild(line: string, lineNumber: number): QuestionBlock | undefined {
  const match = /^[ \t]*[-+*][ \t]+❓[ \t]*(.+)$/.exec(line);
  if (!match?.[1]) return undefined;
  const { blockId, withoutBlockId } = parseTerminalBlockId(match[1]);
  const question = withoutBlockId.trim();
  if (!question) return undefined;
  return Object.freeze({
    ...(blockId ? { questionId: blockId } : {}),
    question,
    quickOptions: extractQuickOptions(question),
    lineNumber,
    rawLine: line,
  });
}

export function parseAnswerChild(line: string, lineNumber: number): AnswerBlock | undefined {
  const match = /^[ \t]*[-+*][ \t]+✍️[ \t]*(?:答[：:]|Answer[：:])?[ \t]*(.+?)[ \t]*$/i.exec(line);
  if (!match?.[1]) return undefined;
  return Object.freeze({
    answer: match[1].trim(),
    lineNumber,
    rawLine: line,
  });
}

export function parseMemoryBacklinkChild(
  line: string,
  lineNumber: number,
): MemoryBacklink | undefined {
  const match = /^[ \t]*[-+*][ \t]+⬆️[ \t]*\[\[([^\]|]+)(?:\|([^\]]+))?\]\][ \t]*$/.exec(line);
  if (!match?.[1]) return undefined;
  const target = match[1].trim();
  const title = (match[2] ?? target.split("/").pop() ?? target).trim();
  return Object.freeze({
    target,
    title,
    lineNumber,
    rawLine: line,
  });
}

export interface ParsedV2TaskHeader {
  readonly indent: number;
  readonly bullet: "-" | "+" | "*";
  readonly status?: V2TaskStatus;
  readonly isCheckbox: boolean;
  readonly isAutoRecorded: boolean;
  readonly priority?: TaskPriority;
  readonly timeRange?: Readonly<{ startMinutes: number; endMinutes: number }>;
  readonly estimateMinutes?: number;
  readonly inlineProgress?: InlineProgressInfo;
  readonly mention?: AgentMention;
  readonly projectLinks: readonly string[];
  readonly skillLinks: readonly string[];
  readonly blockId?: string;
  readonly title: string;
}

export function indentationWidth(prefix: string): number {
  let width = 0;
  for (const ch of prefix) {
    width = ch === "\t" ? width + (4 - (width % 4)) : width + 1;
  }
  return width;
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/**
 * Replaces the first whole-whitespace-delimited occurrence of `token` in `text` without compiling a `new RegExp`.
 */
function removeWholeWhitespaceToken(
  text: string,
  token: string,
  allowTrailingPunctuation = false,
): string {
  const tokenLen = token.length;
  if (tokenLen === 0) return text;
  let from = 0;
  while (from <= text.length - tokenLen) {
    const idx = text.indexOf(token, from);
    if (idx < 0) return text;
    const beforeOk = idx === 0 || isAsciiWhitespaceCode(text.charCodeAt(idx - 1));
    const afterIdx = idx + tokenLen;
    const afterChar = afterIdx < text.length ? text[afterIdx] : undefined;
    const afterOk =
      afterIdx === text.length
      || isAsciiWhitespaceCode(text.charCodeAt(afterIdx))
      || (allowTrailingPunctuation && afterChar !== undefined && ".,，。；;".includes(afterChar));
    if (beforeOk && afterOk) {
      return `${text.slice(0, idx)} ${text.slice(afterIdx)}`;
    }
    from = idx + 1;
  }
  return text;
}

/**
 * Parses a single Markdown unordered list line under Grammar v2 rules.
 * Returns undefined for non-list lines or structured child metadata lines (⏱, 🔗, ①, ❓, ✍️, ⬆️, ![[...]]).
 */
export function parseV2ListLine(line: string): ParsedV2TaskHeader | undefined {
  const listMatch = /^([ \t]*)([-+*])([ \t]+)(.+)$/.exec(line);
  if (!listMatch) return undefined;
  const indent = indentationWidth(listMatch[1]!);
  const bullet = listMatch[2] as "-" | "+" | "*";
  const rawRest = listMatch[4]!;

  // Exclude structured child metadata lines & mirror embeds from task-node classification
  if (
    /^(?:⏱|🔗|❓|✍️|⬆️|🤖|💬|…[ \t]+已折叠|!\[\[|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳][ \t]|#[0-9]{1,4}[ \t]|LOGBOOK::|CLOCK:)/i.test(
      rawRest,
    )
  ) {
    return undefined;
  }

  const { blockId, withoutBlockId } = parseTerminalBlockId(rawRest);
  let cursor = withoutBlockId.trim();
  let status: V2TaskStatus | undefined;
  let isCheckbox = false;
  let isAutoRecorded = false;

  // 1. Standard Markdown checkbox `[ ]`, `[x]`, `[X]`
  if (cursor.charCodeAt(0) === 91 /* [ */) {
    const cbMatch = /^\[([ xX])\][ \t]+(.*)$/.exec(cursor);
    if (cbMatch) {
      isCheckbox = true;
      status = cbMatch[1] === " " ? "TODO" : "DONE";
      cursor = cbMatch[2]!.trim();
    }
  } else {
    // 2. V2 keyword prefix (e.g. TODO, DOING, DELEGATED, NEEDOK?, HITLIMIT, TOREVIEW, PAUSED, WAITING, DONE, SUSPENDED, CANCELLED)
    const firstCode = cursor.charCodeAt(0);
    if (firstCode >= 65 && firstCode <= 90) {
      const kwMatch = /^([A-Z]+\??)(?:[ \t]+(.*)|$)/.exec(cursor);
      if (kwMatch?.[1] && isV2TaskStatus(kwMatch[1])) {
        status = kwMatch[1];
        cursor = (kwMatch[2] ?? "").trim();
      }
    }
  }

  // Optional leading `🤖` auto-record marker placed after the status, either directly or after
  // the `HH:MM` clock (`- DOING 19:52 🤖 · @claude …`, Scene 04).
  if (
    status
    && (/^(?:[0-9]{1,2}:[0-9]{2}[ \t]+)?🤖(?:[ \t]*·|[ \t]+|$)/.test(cursor))
  ) {
    isAutoRecorded = true;
  }

  // Optional leading single timestamp like `19:52 · ...` or `19:52 🤖 · ...`
  if (cursor.includes("·")) {
    cursor = cursor.replace(/^[0-9]{1,2}:[0-9]{2}[ \t]*(?:🤖[ \t]*)?·[ \t]*/, "");
  }

  // Remove a `🤖` marker that follows the status directly (`DOING 🤖 …`).
  if (status && /^🤖(?:[ \t]+|$)/.test(cursor)) {
    isAutoRecorded = true;
    cursor = cursor.replace(/^🤖[ \t]*/, "");
  }

  const priority = cursor.includes("[#") ? parsePriorityToken(cursor) : undefined;
  const timeRange = parseV2TimeRange(cursor);
  let leadingClock: Readonly<{ readonly startMinutes: number; readonly rawText: string }> | undefined;
  if (!timeRange && cursor.includes(":")) {
    const withoutLeadingPrio = priority ? cursor.replace(/^\[#[ABCabc]\][ \t]+/, "") : cursor;
    const clockMatch = /^([0-9]{1,2}:[0-9]{2})(?=[ \t]+|$)/.exec(withoutLeadingPrio);
    if (clockMatch?.[1]) {
      const [hh, mm] = clockMatch[1].split(":");
      const startMinutes = parseClockMinutes(hh!, mm!);
      if (startMinutes !== undefined) {
        leadingClock = Object.freeze({ startMinutes, rawText: clockMatch[1] });
      }
    }
  }
  const durationSource = timeRange
    ? cursor.replace(timeRange.rawText, " ")
    : leadingClock
      ? cursor.replace(leadingClock.rawText, " ")
      : cursor;
  const duration = parseV2DurationMinutes(durationSource);
  const resolvedTimeRange = timeRange
    ? Object.freeze({ startMinutes: timeRange.startMinutes, endMinutes: timeRange.endMinutes })
    : leadingClock
      ? Object.freeze({
          startMinutes: leadingClock.startMinutes,
          endMinutes: leadingClock.startMinutes + (duration?.minutes ?? 15),
        })
      : undefined;
  const inlineProgress =
    cursor.includes("%") || cursor.includes("/") || cursor.includes("半")
      ? parseInlineProgress(cursor)
      : undefined;
  const mention = parseAgentMention(cursor);
  const { projectLinks, skillLinks } = parseWikiLinks(cursor);

  // Build clean display title (preserving semantic text, removing owned prefix/range/duration/priority/mention)
  let title = cursor;
  if (priority) title = title.replace(/(?:^|\s)\[#[ABCabc]\](?=\s|$)/, " ");
  if (timeRange) title = removeWholeWhitespaceToken(title, timeRange.rawText);
  else if (leadingClock) title = removeWholeWhitespaceToken(title, leadingClock.rawText);
  if (duration) title = removeWholeWhitespaceToken(title, duration.rawText);
  if (mention) title = removeWholeWhitespaceToken(title, mention.rawText, true);
  if (inlineProgress && !inlineProgress.manual) {
    title = removeWholeWhitespaceToken(title, inlineProgress.rawText);
  }
  if (status) {
    const trimmedLeading = title.trimStart();
    if (/^🤖(?:[ \t]+|$)/.test(trimmedLeading)) {
      isAutoRecorded = true;
      title = trimmedLeading.replace(/^🤖[ \t]*/, "");
    }
  }
  if (title.includes("[[")) {
    title = title
      .replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?\|([^\]]+)\]\]/g, "$2")
      .replace(/\[\[([^\]|#]+)(?:#[^\]]+)?\]\]/g, "$1");
  }
  title = title.replace(/\s+/g, " ").trim();

  if (!title) return undefined;

  return Object.freeze({
    indent,
    bullet,
    ...(status ? { status } : {}),
    isCheckbox,
    isAutoRecorded,
    ...(priority ? { priority } : {}),
    ...(resolvedTimeRange ? { timeRange: resolvedTimeRange } : {}),
    ...(duration ? { estimateMinutes: duration.minutes } : {}),
    ...(inlineProgress ? { inlineProgress } : {}),
    ...(mention ? { mention } : {}),
    projectLinks,
    skillLinks,
    ...(blockId ? { blockId } : {}),
    title,
  });
}
