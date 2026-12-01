import type { ObsidianProtocolData, Plugin } from "obsidian";

export type SpiralDayProtocolIntent =
  | Readonly<{ readonly action: "open-deck" }>
  | Readonly<{ readonly action: "rescan" }>
  | Readonly<{ readonly action: "open-dashboard" }>
  | Readonly<{ readonly action: "open-workbench" }>
  | Readonly<{ readonly action: "jump"; readonly file: string; readonly line: number }>
  | Readonly<{ readonly action: "focus-session"; readonly sessionId: string }>;

export interface SpiralDayProtocolHandlers {
  readonly openDeck: () => void | Promise<void>;
  readonly rescan: () => void | Promise<void>;
  readonly openDashboard: () => void | Promise<void>;
  readonly openWorkbench: () => void | Promise<void>;
  readonly jumpToLine: (file: string, line: number) => void | Promise<void>;
  readonly onFocusSession?: (sessionId: string) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;

/**
 * A session id is opaque but constrained: printable path-safe ASCII only, bounded
 * length, and no `..` segment that could be mistaken for traversal.
 */
export function isValidProtocolSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value) && !value.includes("..");
}

/**
 * Pure parser for `obsidian://spiral-day?...` protocol query parameters (`M17`).
 * Rejects path traversal (`..`), null bytes, and unknown actions fail-closed.
 */
export function parseSpiralDayProtocolParams(
  params: Readonly<Record<string, string | undefined>>,
): SpiralDayProtocolIntent | undefined {
  const action = (params.action ?? "").trim().toLowerCase();
  if (action === "open-deck") return Object.freeze({ action: "open-deck" });
  if (action === "rescan") return Object.freeze({ action: "rescan" });
  if (action === "open-dashboard") return Object.freeze({ action: "open-dashboard" });
  if (action === "open-workbench") return Object.freeze({ action: "open-workbench" });
  if (action === "focus-session") {
    const sessionId = params.sessionId ?? "";
    if (!isValidProtocolSessionId(sessionId)) return undefined;
    return Object.freeze({ action: "focus-session", sessionId });
  }
  if (action === "jump") {
    const file = (params.file ?? "").trim();
    if (!file || file.includes("\0")) return undefined;
    if (file.startsWith("/") || file.startsWith("\\") || /^[a-zA-Z]:/.test(file)) return undefined;
    const segments = file.split(/[/\\]/);
    if (segments.some((seg) => seg === "..")) return undefined;
    let line = 0;
    if (params.line !== undefined && params.line.trim() !== "") {
      const trimmedLine = params.line.trim();
      if (!/^\d+$/.test(trimmedLine)) return undefined;
      const parsedLine = Number.parseInt(trimmedLine, 10);
      if (!Number.isSafeInteger(parsedLine) || parsedLine < 0) return undefined;
      line = parsedLine;
    }
    return Object.freeze({ action: "jump", file, line });
  }
  return undefined;
}

export async function dispatchSpiralDayProtocolIntent(
  intent: SpiralDayProtocolIntent,
  handlers: SpiralDayProtocolHandlers,
): Promise<void> {
  if (intent.action === "open-deck") {
    await handlers.openDeck();
  } else if (intent.action === "rescan") {
    await handlers.rescan();
  } else if (intent.action === "open-dashboard") {
    await handlers.openDashboard();
  } else if (intent.action === "open-workbench") {
    await handlers.openWorkbench();
  } else if (intent.action === "jump") {
    await handlers.jumpToLine(intent.file, intent.line);
  } else if (intent.action === "focus-session") {
    await handlers.onFocusSession?.(intent.sessionId);
  }
}

/**
 * Registers the `obsidian://spiral-day` protocol handler on the Obsidian plugin lifecycle.
 */
export function registerSpiralDayProtocolHandler(
  plugin: Plugin,
  handlers: SpiralDayProtocolHandlers,
): void {
  if (typeof plugin.registerObsidianProtocolHandler !== "function") return;
  plugin.registerObsidianProtocolHandler("spiral-day", (params: ObsidianProtocolData) => {
    const intent = parseSpiralDayProtocolParams(params);
    if (!intent) return;
    void dispatchSpiralDayProtocolIntent(intent, handlers).catch((error) => {
      handlers.onError?.(error);
    });
  });
}
