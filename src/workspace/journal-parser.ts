import {
  indentationWidth,
  parseAnswerChild,
  parseMemoryBacklinkChild,
  parseMirrorEmbed,
  parseQuestionChild,
  parseSessionLinkChild,
  parseStructuredRoundChild,
  parseTimingChild,
  parseV2ListLine,
} from "../core/grammar-v2";
import { checkMainlineRecommendation } from "../core/task-state";
import { isFenceClose, matchFenceOpen } from "../core/text-lines";
import type {
  AgentMention,
  AgentProviderId,
  AnswerBlock,
  InlineProgressInfo,
  InnerTrackSpan,
  JournalDocument,
  JournalFixedEvent,
  JournalRoundRecord,
  JournalSection,
  JournalTaskNode,
  MemoryBacklink,
  MirrorRef,
  QuestionBlock,
  SessionLinkRef,
  TaskPriority,
  TimingBlock,
  V2TaskStatus,
} from "../core/v2-types";

interface MutableTaskNode {
  readonly id: string;
  readonly blockId?: string;
  readonly path: string;
  readonly lineNumber: number;
  endLineNumber: number;
  readonly indent: number;
  readonly bullet: "-" | "+" | "*";
  readonly status: V2TaskStatus;
  readonly priority?: TaskPriority;
  readonly title: string;
  readonly rawFirstLine: string;
  readonly timeRange?: Readonly<{ startMinutes: number; endMinutes: number }>;
  readonly estimateMinutes?: number;
  readonly inlineProgress?: InlineProgressInfo;
  readonly mention?: AgentMention;
  readonly projectLinks: readonly string[];
  readonly skillLinks: readonly string[];
  readonly timingBlocks: TimingBlock[];
  readonly sessionLinks: SessionLinkRef[];
  readonly rounds: JournalRoundRecord[];
  readonly questions: QuestionBlock[];
  readonly answers: AnswerBlock[];
  readonly memoryBacklinks: MemoryBacklink[];
  readonly mirrorRefs: MirrorRef[];
  readonly children: MutableTaskNode[];
}

function findFrontmatterEnd(lines: readonly string[]): number {
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---" || lines[i] === "...") return i;
  }
  return -1;
}

function freezeTaskNode(node: MutableTaskNode): JournalTaskNode {
  const children = Object.freeze(node.children.map(freezeTaskNode));
  const isAiLinked =
    node.mention !== undefined
    || node.sessionLinks.length > 0
    || node.rounds.length > 0
    || node.questions.length > 0
    || node.answers.length > 0
    || node.memoryBacklinks.length > 0
    || children.some((child) => child.isAiLinked);

  let hasTokens = false;
  let tokenSum = 0;
  for (const round of node.rounds) {
    if (round.tokens !== undefined && Number.isFinite(round.tokens)) {
      hasTokens = true;
      tokenSum += round.tokens;
    }
  }
  for (const child of children) {
    if (child.tokens !== undefined && Number.isFinite(child.tokens)) {
      hasTokens = true;
      tokenSum += child.tokens;
    }
  }

  let progressPercent = 0;
  if (node.status === "DONE") {
    progressPercent = 100;
  } else if (node.inlineProgress !== undefined) {
    progressPercent = node.inlineProgress.percent;
  } else if (children.length > 0) {
    const doneChildren = children.filter((child) => child.status === "DONE").length;
    progressPercent = Math.round((doneChildren / children.length) * 100);
  }

  return Object.freeze({
    id: node.id,
    ...(node.blockId !== undefined ? { blockId: node.blockId } : {}),
    path: node.path,
    lineNumber: node.lineNumber,
    endLineNumber: node.endLineNumber,
    indent: node.indent,
    bullet: node.bullet,
    status: node.status,
    ...(node.priority !== undefined ? { priority: node.priority } : {}),
    title: node.title,
    rawFirstLine: node.rawFirstLine,
    ...(node.timeRange !== undefined ? { timeRange: node.timeRange } : {}),
    ...(node.estimateMinutes !== undefined ? { estimateMinutes: node.estimateMinutes } : {}),
    ...(node.inlineProgress !== undefined ? { inlineProgress: node.inlineProgress } : {}),
    progressPercent,
    ...(node.mention !== undefined ? { mention: node.mention } : {}),
    projectLinks: node.projectLinks,
    skillLinks: node.skillLinks,
    timingBlocks: Object.freeze([...node.timingBlocks]),
    sessionLinks: Object.freeze([...node.sessionLinks]),
    rounds: Object.freeze([...node.rounds]),
    questions: Object.freeze([...node.questions]),
    answers: Object.freeze([...node.answers]),
    memoryBacklinks: Object.freeze([...node.memoryBacklinks]),
    mirrorRefs: Object.freeze([...node.mirrorRefs]),
    children,
    isAiLinked,
    ...(hasTokens ? { tokens: tokenSum } : {}),
  });
}

function extendStackEndLines(stack: readonly MutableTaskNode[], lineNumber: number): void {
  for (const ancestor of stack) {
    if (lineNumber > ancestor.endLineNumber) ancestor.endLineNumber = lineNumber;
  }
}

/**
 * Full-document Markdown parser for Spiral Day v2 Daily Notes.
 * Pure & read-only: preserves every line number, block ID, nested subtask,
 * fixed event, and structured AI child block (`⏱`, `🔗`, `①`, `❓`, `✍️`, `⬆️`, `![[...]]`).
 */
export function parseJournalDocument(path: string, markdown: string): JournalDocument {
  const lines = markdown.split(/\r?\n/);
  const frontmatterEndLine = findFrontmatterEnd(lines);
  const frontmatter = frontmatterEndLine > 0
    ? lines.slice(1, frontmatterEndLine).join("\n")
    : undefined;

  const sections: Array<{ heading: string; level: number; startLine: number; endLine: number }> = [];
  const rootTasks: MutableTaskNode[] = [];
  const fixedEvents: JournalFixedEvent[] = [];
  const taskStack: MutableTaskNode[] = [];

  let openFence: { char: "`" | "~"; length: number; insideTask: boolean } | undefined;

  for (let lineNumber = frontmatterEndLine + 1; lineNumber < lines.length; lineNumber += 1) {
    const line = lines[lineNumber]!;
    if (openFence) {
      if (openFence.insideTask && taskStack.length > 0) {
        extendStackEndLines(taskStack, lineNumber);
      }
      if (isFenceClose(line, openFence.char, openFence.length)) {
        openFence = undefined;
      }
      continue;
    }
    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      while (taskStack.length > 0 && taskStack[taskStack.length - 1]!.indent >= fenceOpen.indent) {
        taskStack.pop();
      }
      const insideTask = taskStack.length > 0 && fenceOpen.indent > taskStack[taskStack.length - 1]!.indent;
      if (insideTask) {
        extendStackEndLines(taskStack, lineNumber);
      } else {
        taskStack.length = 0;
      }
      openFence = { char: fenceOpen.char, length: fenceOpen.length, insideTask };
      continue;
    }

    if (line.trim() === "") {
      // Preserve loose-list hierarchy until the next non-empty line's indentation proves the list ended
      continue;
    }

    const headingMatch = /^(#{1,6})[ \t]+(.+?)[ \t]*#*$/.exec(line);
    if (headingMatch) {
      taskStack.length = 0;
      const previous = sections[sections.length - 1];
      if (previous) previous.endLine = lineNumber - 1;
      sections.push({
        heading: headingMatch[2]!.trim(),
        level: headingMatch[1]!.length,
        startLine: lineNumber,
        endLine: lines.length - 1,
      });
      continue;
    }

    const leadingWs = /^([ \t]*)/.exec(line)![1]!;
    const indent = indentationWidth(leadingWs);

    while (taskStack.length > 0 && taskStack[taskStack.length - 1]!.indent >= indent) {
      taskStack.pop();
    }

    const parent = taskStack[taskStack.length - 1];
    if (parent) {
      const timing = parseTimingChild(line, lineNumber);
      if (timing) {
        parent.timingBlocks.push(timing);
        extendStackEndLines(taskStack, lineNumber);
        continue;
      }
      const sessionLink = parseSessionLinkChild(line, lineNumber);
      if (sessionLink) {
        parent.sessionLinks.push(sessionLink);
        extendStackEndLines(taskStack, lineNumber);
        continue;
      }
      const round = parseStructuredRoundChild(line, lineNumber);
      if (round) {
        parent.rounds.push(round);
        extendStackEndLines(taskStack, lineNumber);
        continue;
      }
      const question = parseQuestionChild(line, lineNumber);
      if (question) {
        parent.questions.push(question);
        extendStackEndLines(taskStack, lineNumber);
        continue;
      }
      const answer = parseAnswerChild(line, lineNumber);
      if (answer) {
        parent.answers.push(answer);
        extendStackEndLines(taskStack, lineNumber);
        continue;
      }
      const memoryBacklink = parseMemoryBacklinkChild(line, lineNumber);
      if (memoryBacklink) {
        parent.memoryBacklinks.push(memoryBacklink);
        extendStackEndLines(taskStack, lineNumber);
        continue;
      }
      const mirrorRef = parseMirrorEmbed(line, lineNumber);
      if (mirrorRef) {
        parent.mirrorRefs.push(mirrorRef);
        extendStackEndLines(taskStack, lineNumber);
        continue;
      }
    }

    const parsed = parseV2ListLine(line);
    if (!parsed) {
      if (parent && indent > parent.indent) {
        extendStackEndLines(taskStack, lineNumber);
      } else {
        taskStack.length = 0;
      }
      continue;
    }

    if (parsed.timeRange && parsed.indent <= 3) {
      const startMinutes = parsed.timeRange.startMinutes;
      const rawEnd = parsed.timeRange.endMinutes;
      const endMinutes = rawEnd < startMinutes ? rawEnd + 1440 : rawEnd;
      if (endMinutes > startMinutes) {
        fixedEvents.push(
          Object.freeze({
            id: parsed.blockId ? `fixed-${parsed.blockId}` : `fixed-${lineNumber}`,
            ...(parsed.blockId !== undefined ? { blockId: parsed.blockId } : {}),
            path,
            lineNumber,
            title: parsed.title,
            startMinutes,
            endMinutes,
            ...(parsed.status !== undefined ? { status: parsed.status } : {}),
            source: "journal" as const,
            rawLine: line,
          }),
        );
      }
    }

    if (parsed.status) {
      const node: MutableTaskNode = {
        id: parsed.blockId ? `task-${parsed.blockId}` : `task-${lineNumber}`,
        ...(parsed.blockId !== undefined ? { blockId: parsed.blockId } : {}),
        path,
        lineNumber,
        endLineNumber: lineNumber,
        indent: parsed.indent,
        bullet: parsed.bullet,
        status: parsed.status,
        ...(parsed.priority !== undefined ? { priority: parsed.priority } : {}),
        title: parsed.title,
        rawFirstLine: line,
        ...(parsed.timeRange !== undefined ? { timeRange: parsed.timeRange } : {}),
        ...(parsed.estimateMinutes !== undefined ? { estimateMinutes: parsed.estimateMinutes } : {}),
        ...(parsed.inlineProgress !== undefined ? { inlineProgress: parsed.inlineProgress } : {}),
        ...(parsed.mention !== undefined ? { mention: parsed.mention } : {}),
        projectLinks: parsed.projectLinks,
        skillLinks: parsed.skillLinks,
        timingBlocks: [],
        sessionLinks: [],
        rounds: [],
        questions: [],
        answers: [],
        memoryBacklinks: [],
        mirrorRefs: [],
        children: [],
      };
      if (parent) {
        parent.children.push(node);
        extendStackEndLines(taskStack, lineNumber);
      } else {
        rootTasks.push(node);
      }
      taskStack.push(node);
    } else if (parent && parsed.indent > parent.indent) {
      extendStackEndLines(taskStack, lineNumber);
    }
  }

  const frozenSections: readonly JournalSection[] = Object.freeze(
    sections.map((section) => Object.freeze({ ...section })),
  );
  const frozenTasks = Object.freeze(rootTasks.map(freezeTaskNode));
  const mainlineTasks = Object.freeze(
    frozenTasks.filter((task) => task.priority === "A" && task.status !== "CANCELLED"),
  );
  const mainlineCheck = checkMainlineRecommendation(frozenTasks);

  return Object.freeze({
    path,
    ...(frontmatter !== undefined ? { frontmatter } : {}),
    frontmatterEndLine,
    sections: frozenSections,
    tasks: frozenTasks,
    fixedEvents: Object.freeze(fixedEvents),
    mainlineTasks,
    mainlineExceedsRecommended: mainlineCheck.exceedsRecommended,
    lineCount: lines.length,
  });
}

function resolveTaskProvider(task: JournalTaskNode): AgentProviderId {
  if (task.mention) return task.mention.provider;
  if (task.sessionLinks[0]) return task.sessionLinks[0].provider;
  const roundProvider = task.rounds.find((round) => round.provider !== undefined)?.provider;
  if (roundProvider) return roundProvider;
  return "claude";
}

function walkTasks(
  tasks: readonly JournalTaskNode[],
  visitor: (task: JournalTaskNode) => void,
): void {
  for (const task of tasks) {
    visitor(task);
    if (task.children.length > 0) walkTasks(task.children, visitor);
  }
}

/**
 * Extracts concentric inner-ring AI collaboration spans directly from parsed journal tasks
 * that carry AI linkage (`@agent`, `🔗`, `①`, etc.) and explicit timing blocks or time ranges.
 */
export function extractInnerTrackSpansFromJournal(
  doc: JournalDocument,
  dayCutoffHour = 0,
): readonly InnerTrackSpan[] {
  const cutoffMin = Math.max(0, Math.min(12, Math.floor(dayCutoffHour))) * 60;
  const spans: InnerTrackSpan[] = [];
  walkTasks(doc.tasks, (task) => {
    if (!task.isAiLinked) return;
    const provider = resolveTaskProvider(task);
    const sessionId = task.sessionLinks[0]?.sessionId ?? task.blockId ?? task.id;
    let tokensAssigned = false;

    if (task.timingBlocks.length > 0) {
      task.timingBlocks.forEach((timing, index) => {
        const startMinutes =
          cutoffMin > 0 && timing.startMinutes < cutoffMin
            ? timing.startMinutes + 1440
            : timing.startMinutes;
        let effectiveEnd =
          cutoffMin > 0 && timing.endMinutes < cutoffMin
            ? timing.endMinutes + 1440
            : timing.endMinutes;
        if (effectiveEnd <= startMinutes) {
          if (timing.durationMinutes > 0) {
            effectiveEnd = cutoffMin > 0 ? startMinutes + timing.durationMinutes : 1440;
          } else {
            return;
          }
        }
        const includeTokens = !tokensAssigned && task.tokens !== undefined;
        if (includeTokens) tokensAssigned = true;
        spans.push(
          Object.freeze({
            id: `${task.id}-t${index}`,
            sessionId,
            provider,
            title: task.title,
            startMinutes,
            endMinutes: effectiveEnd,
            status: task.status,
            ...(includeTokens && task.tokens !== undefined ? { tokens: task.tokens } : {}),
            ...(task.blockId !== undefined ? { blockId: task.blockId } : {}),
            sourcePath: doc.path,
            lineNumber: task.lineNumber,
          }),
        );
      });
      return;
    }

    if (task.timeRange) {
      const startMinutes =
        cutoffMin > 0 && task.timeRange.startMinutes < cutoffMin
          ? task.timeRange.startMinutes + 1440
          : task.timeRange.startMinutes;
      const mappedEnd =
        cutoffMin > 0 && task.timeRange.endMinutes < cutoffMin
          ? task.timeRange.endMinutes + 1440
          : task.timeRange.endMinutes;
      const effectiveEnd =
        mappedEnd > startMinutes
          ? mappedEnd
          : task.timeRange.endMinutes < task.timeRange.startMinutes
            ? cutoffMin > 0
              ? task.timeRange.endMinutes + 1440
              : 1440
            : mappedEnd;
      if (effectiveEnd > startMinutes) {
        spans.push(
          Object.freeze({
            id: `${task.id}-range`,
            sessionId,
            provider,
            title: task.title,
            startMinutes,
            endMinutes: effectiveEnd,
            status: task.status,
            ...(task.tokens !== undefined ? { tokens: task.tokens } : {}),
            ...(task.blockId !== undefined ? { blockId: task.blockId } : {}),
            sourcePath: doc.path,
            lineNumber: task.lineNumber,
          }),
        );
      }
    }
  });
  return Object.freeze(spans);
}
