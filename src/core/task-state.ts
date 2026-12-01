import type { PlanItemStatus } from "./model";
import type {
  InlineProgressInfo,
  JournalTaskNode,
  KanbanLane,
  TaskPriority,
  V2TaskStatus,
} from "./v2-types";

export const V2_TASK_STATUSES: readonly V2TaskStatus[] = Object.freeze([
  "TODO",
  "DOING",
  "DELEGATED",
  "NEEDOK?",
  "HITLIMIT",
  "TOREVIEW",
  "PAUSED",
  "WAITING",
  "DONE",
  "SUSPENDED",
  "CANCELLED",
]);

export const MAX_RECOMMENDED_MAINLINES = 3;

export type OrganizerSection = "doing" | "todo" | "done";

export interface V2TaskStatusMeta {
  readonly status: V2TaskStatus;
  readonly icon: string;
  readonly cssTone: string;
  readonly spiralColorVar: string;
  readonly kanbanLane: KanbanLane;
  readonly organizerSection: OrganizerSection;
  readonly isActive: boolean;
  readonly isTerminal: boolean;
  readonly isSchedulable: boolean;
  readonly isHumanSettable: boolean;
}

export const V2_STATUS_META: Readonly<Record<V2TaskStatus, V2TaskStatusMeta>> = Object.freeze({
  TODO: Object.freeze({
    status: "TODO",
    icon: "○",
    cssTone: "todo",
    spiralColorVar: "--spiral-day-v2-todo",
    kanbanLane: "TODO",
    organizerSection: "todo",
    isActive: false,
    isTerminal: false,
    isSchedulable: true,
    isHumanSettable: true,
  }),
  DOING: Object.freeze({
    status: "DOING",
    icon: "◔",
    cssTone: "doing",
    spiralColorVar: "--spiral-day-v2-doing",
    kanbanLane: "DOING",
    organizerSection: "doing",
    isActive: true,
    isTerminal: false,
    isSchedulable: true,
    isHumanSettable: true,
  }),
  DELEGATED: Object.freeze({
    status: "DELEGATED",
    icon: "✈",
    cssTone: "delegated",
    spiralColorVar: "--spiral-day-v2-delegated",
    kanbanLane: "DOING",
    organizerSection: "doing",
    isActive: true,
    isTerminal: false,
    isSchedulable: false,
    isHumanSettable: false,
  }),
  "NEEDOK?": Object.freeze({
    status: "NEEDOK?",
    icon: "✋",
    cssTone: "needok",
    spiralColorVar: "--spiral-day-v2-needok",
    kanbanLane: "REVIEW",
    organizerSection: "doing",
    isActive: true,
    isTerminal: false,
    isSchedulable: false,
    isHumanSettable: false,
  }),
  HITLIMIT: Object.freeze({
    status: "HITLIMIT",
    icon: "◔",
    cssTone: "hitlimit",
    spiralColorVar: "--sd-status-hitlimit",
    kanbanLane: "REVIEW",
    organizerSection: "doing",
    isActive: true,
    isTerminal: false,
    isSchedulable: false,
    isHumanSettable: true,
  }),
  TOREVIEW: Object.freeze({
    status: "TOREVIEW",
    icon: "👁",
    cssTone: "toreview",
    spiralColorVar: "--spiral-day-v2-toreview",
    kanbanLane: "REVIEW",
    organizerSection: "doing",
    isActive: true,
    isTerminal: false,
    isSchedulable: false,
    isHumanSettable: true,
  }),
  PAUSED: Object.freeze({
    status: "PAUSED",
    icon: "⏸",
    cssTone: "paused",
    spiralColorVar: "--spiral-day-v2-paused",
    kanbanLane: "TODO",
    organizerSection: "todo",
    isActive: false,
    isTerminal: false,
    isSchedulable: false,
    isHumanSettable: true,
  }),
  WAITING: Object.freeze({
    status: "WAITING",
    icon: "⏳",
    cssTone: "waiting",
    spiralColorVar: "--spiral-day-v2-waiting",
    kanbanLane: "REVIEW",
    organizerSection: "todo",
    isActive: false,
    isTerminal: false,
    isSchedulable: false,
    isHumanSettable: true,
  }),
  DONE: Object.freeze({
    status: "DONE",
    icon: "✓",
    cssTone: "done",
    spiralColorVar: "--spiral-day-v2-done",
    kanbanLane: "DONE",
    organizerSection: "done",
    isActive: false,
    isTerminal: true,
    isSchedulable: false,
    isHumanSettable: true,
  }),
  SUSPENDED: Object.freeze({
    status: "SUSPENDED",
    icon: "−",
    cssTone: "suspended",
    spiralColorVar: "--spiral-day-v2-suspended",
    kanbanLane: "DONE",
    organizerSection: "done",
    isActive: false,
    isTerminal: true,
    isSchedulable: false,
    isHumanSettable: true,
  }),
  CANCELLED: Object.freeze({
    status: "CANCELLED",
    icon: "×",
    cssTone: "cancelled",
    spiralColorVar: "--spiral-day-v2-cancelled",
    kanbanLane: "DONE",
    organizerSection: "done",
    isActive: false,
    isTerminal: true,
    isSchedulable: false,
    isHumanSettable: true,
  }),
});

export const HUMAN_SETTABLE_STATUSES: readonly V2TaskStatus[] = Object.freeze(
  V2_TASK_STATUSES.filter((status) => V2_STATUS_META[status].isHumanSettable),
);

export function isV2TaskStatus(value: string): value is V2TaskStatus {
  return Object.prototype.hasOwnProperty.call(V2_STATUS_META, value);
}

export function v2StatusFromPlanItemStatus(status: PlanItemStatus): V2TaskStatus {
  if (status === "done") return "DONE";
  return "TODO";
}

export function planItemStatusFromV2(status: V2TaskStatus): PlanItemStatus {
  if (status === "DONE" || status === "CANCELLED" || status === "SUSPENDED") return "done";
  return "open";
}

export function priorityRank(priority: TaskPriority | undefined): number {
  if (priority === "A") return 0;
  if (priority === "B") return 1;
  if (priority === "C") return 2;
  return 3;
}

export function parsePriorityToken(text: string): TaskPriority | undefined {
  const match = /(?:^|\s)\[#([ABCabc])\](?=\s|$)/.exec(text);
  if (!match?.[1]) return undefined;
  return match[1].toUpperCase() as TaskPriority;
}

export interface FuzzyPriorityNormalizationResult {
  readonly changed: boolean;
  readonly line: string;
  readonly priority?: TaskPriority;
}

export interface NormalizeFuzzyPriorityOptions {
  readonly underTodosSection?: boolean;
  readonly expectedLineText?: string;
}

function parseFuzzyPriorityToken(token: string): TaskPriority | undefined {
  // Accept uppercase bare A/B/C (NEVER bare lowercase a/b/c which collides with English "a ...")
  if (token === "A" || token === "B" || token === "C") return token;
  // Accept explicit priority shorthands: [a]/[A], #a/#A, a./a:/a)/A./A:/A)
  const explicitLetter = /^(?:\[([abcABC])\]|#([abcABC])|([abcABC])[.:)])$/.exec(token);
  if (explicitLetter) {
    const letter = (explicitLetter[1] ?? explicitLetter[2] ?? explicitLetter[3])!.toUpperCase();
    return letter as TaskPriority;
  }
  // Accept P0 / P1 / P2 (case-insensitive)
  const pMatch = /^[pP]([012])$/.exec(token);
  if (pMatch) {
    return pMatch[1] === "0" ? "A" : pMatch[1] === "1" ? "B" : "C";
  }
  return undefined;
}

/**
 * Normalizes quick fuzzy priority entry on line blur into canonical `[#A]` / `[#B]` / `[#C]`:
 * - `- todo A Write docs` / `- todo [a] Write docs` / `- todo P0 Write docs` -> `- TODO [#A] Write docs`
 * - `- todoa Write docs` -> `- TODO [#A] Write docs`
 * - `- [ ] B Ship release` / `- [ ] b. Ship release` -> `- [ ] [#B] Ship release`
 * - `- DOING 14:05 C Debug parser` -> `- DOING 14:05 [#C] Debug parser`
 * - `- A Write docs` (when under `todos:` section) -> `- TODO [#A] Write docs`
 * Never turns bare lowercase `"a "` / `"b "` / `"c "` into priority badges.
 */
export function normalizeFuzzyPriorityLine(
  line: string,
  options: NormalizeFuzzyPriorityOptions = {},
): FuzzyPriorityNormalizationResult {
  if (/\[#[ABC]\]/.test(line)) {
    const existing = parsePriorityToken(line);
    return Object.freeze({
      changed: false,
      line,
      ...(existing ? { priority: existing } : {}),
    });
  }

  // Case 1: `- [ ] A ...` / `- [ ] [a] ...` / `- [ ] P0 ...` / `- [ ] a. ...`
  const checkboxMatch = /^([ \t]*[-+*][ \t]+\[ \][ \t]+)(\S+)([ \t]+.+)$/.exec(line);
  if (checkboxMatch) {
    const priority = parseFuzzyPriorityToken(checkboxMatch[2]!);
    if (priority) {
      return Object.freeze({
        changed: true,
        line: `${checkboxMatch[1]}[#${priority}]${checkboxMatch[3]}`,
        priority,
      });
    }
  }

  // Case 2: `- todoa ...` / `- todob ...` / `- todoc ...`
  const fusedTodoMatch = /^([ \t]*[-+*][ \t]+)(?:todo)([abcABC])([ \t]+.+)$/i.exec(line);
  if (fusedTodoMatch) {
    const priority = fusedTodoMatch[2]!.toUpperCase() as TaskPriority;
    return Object.freeze({
      changed: true,
      line: `${fusedTodoMatch[1]}TODO [#${priority}]${fusedTodoMatch[3]}`,
      priority,
    });
  }

  // Case 3: `- <KEYWORD> [HH:MM[-HH:MM]] <PRIORITY_TOKEN> ...`
  const keywordMatch =
    /^([ \t]*[-+*][ \t]+)(TODO|DOING|DELEGATED|NEEDOK\?|HITLIMIT|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)((?:[ \t]+[0-9]{1,2}:[0-9]{2}(?:[-–][0-9]{1,2}:[0-9]{2})?)?)([ \t]+)(\S+)([ \t]+.+)$/i.exec(
      line,
    );
  if (keywordMatch) {
    const priority = parseFuzzyPriorityToken(keywordMatch[5]!);
    if (priority) {
      const keyword = keywordMatch[2]!.toUpperCase() as V2TaskStatus;
      return Object.freeze({
        changed: true,
        line: `${keywordMatch[1]}${keyword}${keywordMatch[3]}${keywordMatch[4]}[#${priority}]${keywordMatch[6]}`,
        priority,
      });
    }
  }

  // Case 4: `- A ...` / `- [a] ...` / `- P0 ...` directly under `todos:` section
  if (options.underTodosSection) {
    const bareMatch = /^([ \t]*[-+*][ \t]+)(\S+)([ \t]+.+)$/.exec(line);
    if (bareMatch) {
      const priority = parseFuzzyPriorityToken(bareMatch[2]!);
      if (priority) {
        return Object.freeze({
          changed: true,
          line: `${bareMatch[1]}TODO [#${priority}]${bareMatch[3]}`,
          priority,
        });
      }
    }
  }

  return Object.freeze({ changed: false, line });
}

export function checkMainlineRecommendation(tasks: readonly JournalTaskNode[]): Readonly<{
  readonly count: number;
  readonly exceedsRecommended: boolean;
  readonly maxRecommended: number;
  readonly activeMainlines: readonly JournalTaskNode[];
}> {
  const activeMainlines = tasks.filter(
    (task) => task.priority === "A" && !V2_STATUS_META[task.status].isTerminal,
  );
  return Object.freeze({
    count: activeMainlines.length,
    exceedsRecommended: activeMainlines.length > MAX_RECOMMENDED_MAINLINES,
    maxRecommended: MAX_RECOMMENDED_MAINLINES,
    activeMainlines: Object.freeze(activeMainlines),
  });
}

const DATE_CUE_RE = /(?:^|\s)(?:due|ddl|by|on|before|after|until|since|date|截止|到期|日期|于)[:：]?\s*$/i;
const PROGRESS_CUE_RE = /(?:进度|完成|progress|step|part|stage|done|completed)[:：\s]*$/i;

/**
 * Parses both v1 `dNN%` and manual inline progress markers (`25%`, `1/3`, `一半`, `半数`).
 * Excludes calendar date patterns (`11/24`, `12/01`, `03/15`, `2026/05/10`) unless preceded
 * by an explicit progress cue. Manual markers are flagged `manual: true` so auto-loggers never overwrite them.
 */
export function parseInlineProgress(text: string): InlineProgressInfo | undefined {
  const v1Match = /(?:^|\s)([dD]([0-9]{1,3})%)(?=\s|$)/.exec(text);
  if (v1Match?.[1] && v1Match[2]) {
    const percent = Math.min(100, Number.parseInt(v1Match[2], 10));
    return Object.freeze({ rawText: v1Match[1], percent, manual: false });
  }

  const pctMatch = /(?:^|\s)(([0-9]{1,3})%)(?=\s|$|[.,，。；;])/.exec(text);
  if (pctMatch?.[1] && pctMatch[2]) {
    const percent = Math.min(100, Number.parseInt(pctMatch[2], 10));
    return Object.freeze({ rawText: pctMatch[1], percent, manual: true });
  }

  const fracPattern = /(?:^|[\s(（])(([0-9]{1,2})\/([0-9]{1,3}))(?=$|[\s.,，。；;)）])(?!\/)/g;
  for (const fracMatch of text.matchAll(fracPattern)) {
    const rawFrac = fracMatch[1];
    const rawNum = fracMatch[2];
    const rawDen = fracMatch[3];
    if (!rawFrac || !rawNum || !rawDen) continue;
    // Skip zero-padded MM/DD calendar dates like `03/15`, `01/05`, `12/01`
    if ((rawNum.length > 1 && rawNum.startsWith("0")) || rawDen.startsWith("0")) {
      continue;
    }
    const num = Number.parseInt(rawNum, 10);
    const den = Number.parseInt(rawDen, 10);
    if (den <= 0 || num > den) continue;
    const matchStart = fracMatch.index ?? 0;
    const prefix = text.slice(0, matchStart);
    // Reject explicit date cues (`due 5/10`, `截止 4/8`) and unpadded `M/DD` dates (`11/24`, `5/20`)
    if (DATE_CUE_RE.test(prefix)) continue;
    if (num >= 1 && num <= 12 && den >= 13 && den <= 31 && !PROGRESS_CUE_RE.test(prefix)) {
      continue;
    }
    const percent = Math.min(100, Math.round((num / den) * 100));
    return Object.freeze({ rawText: rawFrac, percent, manual: true });
  }

  const halfMatch = /(一半|半数)/.exec(text);
  if (halfMatch?.[1]) {
    return Object.freeze({ rawText: halfMatch[1], percent: 50, manual: true });
  }

  return undefined;
}

/**
 * Status dot cycle:
 * - Any non-terminal status -> DONE
 * - DONE -> SUSPENDED
 * - SUSPENDED -> originalState (defaults to TODO)
 * - CANCELLED -> TODO
 */
export function cycleTaskStatus(
  current: V2TaskStatus,
  originalState: V2TaskStatus = "TODO",
): V2TaskStatus {
  const safeOriginal: V2TaskStatus = V2_STATUS_META[originalState].isTerminal
    ? "TODO"
    : originalState;
  if (current === "DONE") return "SUSPENDED";
  if (current === "SUSPENDED") return safeOriginal;
  if (current === "CANCELLED") return "TODO";
  return "DONE";
}

export function formatClockHHMM(totalMinutes: number): string {
  const normalized = ((Math.floor(totalMinutes) % 1440) + 1440) % 1440;
  const hours = Math.floor(normalized / 60);
  const minutes = normalized % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/**
 * Transitions a `TOREVIEW` (or active) task line to `DONE HH:MM-HH:MM ...`,
 * preserving indentation, bullet, title, priority, manual progress, and terminal `^block-id`.
 */
export function transitionLineToDoneWithRange(
  line: string,
  startMinutes: number,
  endMinutes: number,
): string {
  const range = `${formatClockHHMM(startMinutes)}-${formatClockHHMM(endMinutes)}`;
  const kwPattern =
    /^([ \t]*[-+*][ \t]+)(TODO|DOING|DELEGATED|NEEDOK\?|HITLIMIT|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)([ \t]+)(?:[0-9]{1,2}:[0-9]{2}(?:[-–][0-9]{1,2}:[0-9]{2})?(?:[ \t]*·)?[ \t]+)?(.*)$/;
  const kwMatch = kwPattern.exec(line);
  if (kwMatch) {
    return `${kwMatch[1]}DONE${kwMatch[3]}${range} ${kwMatch[4]}`;
  }
  const cbPattern =
    /^([ \t]*[-+*][ \t]+)\[([ xX])\]([ \t]+)(?:[0-9]{1,2}:[0-9]{2}(?:[-–][0-9]{1,2}:[0-9]{2})?(?:[ \t]*·)?[ \t]+)?(.*)$/;
  const cbMatch = cbPattern.exec(line);
  if (cbMatch) {
    return `${cbMatch[1]}[x]${cbMatch[3]}${range} ${cbMatch[4]}`;
  }
  return line;
}

export function rewriteLineStatus(line: string, nextStatus: V2TaskStatus): string {
  const kwPattern =
    /^([ \t]*[-+*][ \t]+)(TODO|DOING|DELEGATED|NEEDOK\?|HITLIMIT|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)([ \t]+.*)$/;
  const kwMatch = kwPattern.exec(line);
  if (kwMatch) {
    return `${kwMatch[1]}${nextStatus}${kwMatch[3]}`;
  }
  const cbPattern = /^([ \t]*[-+*][ \t]+)\[([ xX])\]([ \t]+.*)$/;
  const cbMatch = cbPattern.exec(line);
  if (cbMatch) {
    if (nextStatus === "DONE") return `${cbMatch[1]}[x]${cbMatch[3]}`;
    if (nextStatus === "TODO") return `${cbMatch[1]}[ ]${cbMatch[3]}`;
    return `${cbMatch[1]}${nextStatus}${cbMatch[3]}`;
  }
  const bulletPattern = /^([ \t]*[-+*][ \t]+)(.+)$/;
  const bulletMatch = bulletPattern.exec(line);
  if (bulletMatch) {
    return `${bulletMatch[1]}${nextStatus} ${bulletMatch[2]}`;
  }
  return line;
}

export function rewriteLinePriority(line: string, priority: TaskPriority | null): string {
  // Remove any existing [#A]/[#B]/[#C] token cleanly
  const withoutPriority = line.replace(/([ \t]+)\[#[ABCabc]\](?=[ \t]|$)/, "");
  if (priority === null) return withoutPriority;

  const kwMatch =
    /^([ \t]*[-+*][ \t]+(?:TODO|DOING|DELEGATED|NEEDOK\?|HITLIMIT|TOREVIEW|PAUSED|WAITING|DONE|SUSPENDED|CANCELLED)(?:[ \t]+[0-9]{1,2}:[0-9]{2}(?:[-–][0-9]{1,2}:[0-9]{2})?)?)([ \t]+.*)$/.exec(
      withoutPriority,
    );
  if (kwMatch) {
    return `${kwMatch[1]} [#${priority}]${kwMatch[2]}`;
  }
  const cbMatch = /^([ \t]*[-+*][ \t]+\[[ xX]\])([ \t]+.*)$/.exec(withoutPriority);
  if (cbMatch) {
    return `${cbMatch[1]} [#${priority}]${cbMatch[2]}`;
  }
  const bulletMatch = /^([ \t]*[-+*][ \t]+)(.*)$/.exec(withoutPriority);
  if (bulletMatch) {
    return `${bulletMatch[1]}[#${priority}] ${bulletMatch[2]}`;
  }
  return `[#${priority}] ${withoutPriority}`;
}
