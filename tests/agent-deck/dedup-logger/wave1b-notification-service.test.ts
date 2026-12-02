import assert from "node:assert/strict";
import test from "node:test";

import {
  NotificationService,
  type NotificationFactory,
  type NotificationHandle,
  type NotificationJumpTarget,
  type NotificationPermissionState,
  type NotificationServiceSettings,
  type NotificationSessionView,
} from "../../../src/agent-deck/runtime/notification-service.ts";

class FakeHandle implements NotificationHandle {
  onclick: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  closed = false;

  close(): void {
    this.closed = true;
  }
}

interface CreatedNotification {
  readonly title: string;
  readonly body: string;
  readonly tag?: string;
  readonly handle: FakeHandle;
}

class FakeNotificationFactory implements NotificationFactory {
  supported = true;
  permission: NotificationPermissionState = "granted";
  readonly created: CreatedNotification[] = [];
  permissionRequests = 0;

  isSupported(): boolean {
    return this.supported;
  }

  getPermission(): NotificationPermissionState {
    return this.permission;
  }

  async requestPermission(): Promise<NotificationPermissionState> {
    this.permissionRequests += 1;
    return this.permission;
  }

  create(title: string, options: Readonly<{ body: string; tag?: string }>): NotificationHandle {
    const handle = new FakeHandle();
    this.created.push({
      title,
      body: options.body,
      ...(options.tag ? { tag: options.tag } : {}),
      handle,
    });
    return handle;
  }
}

function sessionView(
  overrides: Partial<NotificationSessionView> & Pick<NotificationSessionView, "sessionId" | "status">,
): NotificationSessionView {
  return Object.freeze({
    provider: "claude",
    title: "给读书笔记 App 加全文搜索",
    ...overrides,
  });
}

function settings(overrides: Partial<NotificationServiceSettings> = {}): NotificationServiceSettings {
  return Object.freeze({
    notifyOnWaiting: true,
    notifyOnReview: true,
    ...overrides,
  });
}

test("NotificationService is transition-only, initial-scan suppressed, deduplicated, and never constructs OS notifications on startup", async () => {
  const factory = new FakeNotificationFactory();
  let factoryCalls = 0;
  const jumps: NotificationJumpTarget[] = [];
  const service = new NotificationService({
    getSettings: () => settings(),
    onJump: (target) => jumps.push(target),
    createFactory: () => {
      factoryCalls += 1;
      return factory;
    },
  });

  // Zero construction side effects: no factory lookup, permission read, or notification
  assert.equal(factoryCalls, 0);
  assert.equal(factory.created.length, 0);
  assert.equal(factory.permissionRequests, 0);
  assert.equal(service.permissionRequested, false);

  const running = sessionView({ sessionId: "sess-1", status: "running" });
  assert.deepEqual(service.notifySnapshot([running]), []);
  assert.equal(service.baselineEstablished, true);
  assert.equal(factoryCalls, 0, "baseline scan must never touch the notification factory");

  // Same status: no alert
  assert.deepEqual(service.notifySnapshot([running]), []);
  assert.equal(factory.created.length, 0);

  // Real transition -> exactly one approval notification
  const waiting = sessionView({
    sessionId: "sess-1",
    status: "waiting-reply",
    lastActiveAtEpochMs: 5_000,
    progress: { pendingApprovalTool: "Write", pendingApprovalTarget: "src/search.ts" },
    boundNotePath: "2026-12-01.md",
    boundLineNumber: 12,
  });
  const fired = service.notifySnapshot([waiting]);
  assert.equal(fired.length, 1);
  assert.equal(fired[0]!.status, "waiting-reply");
  assert.equal(fired[0]!.title, "Claude Code 等你允许");
  assert.equal(fired[0]!.body, "Write: src/search.ts · 点击跳转");
  assert.deepEqual(fired[0]!.target, {
    sessionId: "sess-1",
    provider: "claude",
    filePath: "2026-12-01.md",
    line: 12,
  });
  assert.equal(factoryCalls, 1);
  assert.equal(factory.created.length, 1);

  // Click-to-jump
  factory.created[0]!.handle.onclick?.({});
  assert.deepEqual(jumps, [fired[0]!.target]);
  assert.equal(factory.created[0]!.handle.closed, true);

  // 30s polling on the same wait state never re-alerts
  for (let poll = 0; poll < 5; poll += 1) {
    assert.deepEqual(service.notifySnapshot([waiting]), []);
  }
  assert.equal(factory.created.length, 1);

  // A genuine running -> waiting re-entry with a new action fires again
  service.notifySnapshot([sessionView({ sessionId: "sess-1", status: "running" })]);
  const waitingAgain = sessionView({
    sessionId: "sess-1",
    status: "waiting-reply",
    lastActiveAtEpochMs: 6_000,
    progress: { pendingApprovalTool: "Bash", pendingApprovalTarget: "npm test" },
  });
  assert.equal(service.notifySnapshot([waitingAgain]).length, 1);
  assert.equal(factory.created.length, 2);

  // A brand-new session discovered mid-run is baseline-only, never a startup storm
  assert.deepEqual(
    service.notifySnapshot([
      waitingAgain,
      sessionView({
        sessionId: "sess-new",
        status: "waiting-reply",
        progress: { pendingApprovalTool: "Write", pendingApprovalTarget: "a.ts" },
      }),
    ]),
    [],
  );

  // Explicit permission request is the only path that asks the user
  assert.equal(await service.requestPermission(), "granted");
  assert.equal(factory.permissionRequests, 1);

  service.resetBaseline();
  assert.deepEqual(service.notifySnapshot([waitingAgain]), []);

  service.dispose();
  assert.equal(service.notifySnapshot([waitingAgain]).length, 0);
  service.dispose();
});

test("NotificationService respects settings, locale, permission denial/no-op factories, and dispose closes live handles", async () => {
  const reviewFactory = new FakeNotificationFactory();
  const reviewService = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => reviewFactory,
  });
  reviewService.notifySnapshot([sessionView({ sessionId: "r1", status: "running" })]);
  const review = reviewService.notifySnapshot([
    sessionView({
      sessionId: "r1",
      status: "completed",
      latestConclusion: "单测全绿",
      lastActiveAtEpochMs: 7_000,
    }),
  ]);
  assert.equal(review.length, 1);
  assert.equal(review[0]!.title, "Spiral Day · 等你回复");
  assert.equal(review[0]!.body, "给读书笔记 App 加全文搜索 · 单测全绿");
  reviewService.dispose();

  const quietFactory = new FakeNotificationFactory();
  const quietService = new NotificationService({
    getSettings: () => settings({ notifyOnWaiting: false, notifyOnReview: false, notifyOnHitLimit: false }),
    onJump: () => undefined,
    createFactory: () => quietFactory,
  });
  quietService.notifySnapshot([
    sessionView({ sessionId: "q1", status: "running" }),
    sessionView({ sessionId: "q2", status: "running" }),
  ]);
  assert.deepEqual(
    quietService.notifySnapshot([
      sessionView({
        sessionId: "q1",
        status: "waiting-reply",
        progress: { pendingApprovalTool: "Write", pendingApprovalTarget: "a.ts" },
      }),
      sessionView({ sessionId: "q2", status: "completed" }),
    ]),
    [],
  );
  assert.equal(quietFactory.created.length, 0);
  quietService.dispose();

  const enFactory = new FakeNotificationFactory();
  const enService = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => enFactory,
    locale: "en",
  });
  enService.notifySnapshot([sessionView({ sessionId: "e1", status: "running" })]);
  const en = enService.notifySnapshot([
    sessionView({
      sessionId: "e1",
      status: "waiting-reply",
      progress: { pendingApprovalTool: "Write", pendingApprovalTarget: "src/a.ts" },
    }),
  ]);
  assert.equal(en.length, 1);
  assert.equal(en[0]!.title, "Claude Code needs approval");
  assert.equal(en[0]!.body, "Write: src/a.ts · Click to jump");
  enService.dispose();

  const deniedFactory = new FakeNotificationFactory();
  deniedFactory.permission = "denied";
  const deniedService = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => deniedFactory,
  });
  deniedService.notifySnapshot([sessionView({ sessionId: "d1", status: "running" })]);
  assert.deepEqual(
    deniedService.notifySnapshot([
      sessionView({
        sessionId: "d1",
        status: "waiting-reply",
        progress: { pendingApprovalTool: "Write", pendingApprovalTarget: "a.ts" },
      }),
    ]),
    [],
  );
  assert.equal(deniedFactory.created.length, 0);
  deniedService.dispose();

  const unsupportedFactory = new FakeNotificationFactory();
  unsupportedFactory.supported = false;
  const unsupportedService = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => unsupportedFactory,
  });
  unsupportedService.notifySnapshot([sessionView({ sessionId: "u1", status: "running" })]);
  assert.deepEqual(
    unsupportedService.notifySnapshot([sessionView({ sessionId: "u1", status: "rate-limited" })]),
    [],
  );
  assert.equal(unsupportedFactory.created.length, 0);
  unsupportedService.dispose();

  // dispose closes any still-open OS handles and clears references
  const disposeFactory = new FakeNotificationFactory();
  const disposeService = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => disposeFactory,
  });
  disposeService.notifySnapshot([sessionView({ sessionId: "x1", status: "running" })]);
  assert.equal(
    disposeService.notifySnapshot([
      sessionView({
        sessionId: "x1",
        status: "waiting-reply",
        progress: { pendingApprovalTool: "Write", pendingApprovalTarget: "a.ts" },
      }),
    ]).length,
    1,
  );
  const liveHandle = disposeFactory.created[0]!.handle;
  assert.equal(liveHandle.closed, false);
  disposeService.dispose();
  assert.equal(liveHandle.closed, true);
});

test("rate-limited transitions fire once and honor the notifyOnHitLimit toggle", () => {
  const factory = new FakeNotificationFactory();
  const service = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => factory,
  });
  service.notifySnapshot([sessionView({ sessionId: "h1", status: "running", provider: "codex" })]);
  const fired = service.notifySnapshot([
    sessionView({
      sessionId: "h1",
      status: "rate-limited",
      provider: "codex",
      lastActiveAtEpochMs: 8_000,
    }),
  ]);
  assert.equal(fired.length, 1);
  assert.equal(fired[0]!.title, "Spiral Day · 撞限额");
  assert.equal(fired[0]!.body, "Codex · 给读书笔记 App 加全文搜索");
  assert.deepEqual(service.notifySnapshot([sessionView({ sessionId: "h1", status: "rate-limited", provider: "codex" })]), []);
  service.dispose();
});

test("Wave 5 R-P2-5: live locale switching, OS close pruning, and a bounded live-handle set", () => {
  const factory = new FakeNotificationFactory();
  let locale = "zh-CN";
  const service = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => factory,
    getLocale: () => locale,
  });
  service.notifySnapshot([sessionView({ sessionId: "loc-1", status: "running" })]);
  const zh = service.notifySnapshot([
    sessionView({ sessionId: "loc-1", status: "rate-limited", lastActiveAtEpochMs: 10_000 }),
  ]);
  assert.equal(zh[0]!.title, "Spiral Day · 撞限额");

  locale = "en";
  service.notifySnapshot([sessionView({ sessionId: "loc-1", status: "running", lastActiveAtEpochMs: 11_000 })]);
  const en = service.notifySnapshot([
    sessionView({ sessionId: "loc-1", status: "rate-limited", lastActiveAtEpochMs: 12_000 }),
  ]);
  assert.equal(en[0]!.title, "Spiral Day · Rate limit reached");
  service.dispose();

  // OS-dismissed handles are released, and the live set is capped by closing the oldest.
  const boundedFactory = new FakeNotificationFactory();
  const bounded = new NotificationService({
    getSettings: () => settings(),
    onJump: () => undefined,
    createFactory: () => boundedFactory,
  });
  const sessions = Array.from({ length: 60 }, (_, index) =>
    sessionView({ sessionId: `cap-${index}`, status: "running" }),
  );
  bounded.notifySnapshot(sessions);
  bounded.notifySnapshot(
    sessions.map((session, index) =>
      sessionView({
        sessionId: session.sessionId,
        status: "completed",
        lastActiveAtEpochMs: 100_000 + index,
      }),
    ),
  );
  assert.equal(boundedFactory.created.length, 60);
  const firstHandle = boundedFactory.created[0]!.handle;
  assert.equal(firstHandle.closed, true, "oldest handles are closed once the cap is exceeded");

  // A handle whose OS notification closes itself is dropped from the retained set.
  const live = boundedFactory.created[boundedFactory.created.length - 1]!.handle;
  assert.equal(live.closed, false);
  live.onclose?.({});
  bounded.dispose();
  assert.equal(live.closed, false, "dispose must not close a handle the OS already dismissed");
});
