import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_DAILY_NOTE_CONFIGURATION,
  parseDailyNotePath,
  resolveDailyNotePath,
  type DailyNoteConfiguration,
  type LogicalDate,
} from "../../../src/workspace/daily-notes.ts";

const date = (year: number, month: number, day: number): LogicalDate => ({
  year,
  month,
  day,
});

function resolvedPath(logicalDate: LogicalDate, configuration: DailyNoteConfiguration): string {
  const result = resolveDailyNotePath(logicalDate, configuration);
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result.path;
}

test("WSR-DN-001 requires explicit configuration and exposes defaults explicitly", () => {
  const missing = resolveDailyNotePath(date(2026, 8, 28), undefined);
  assert.deepEqual(missing, {
    ok: false,
    reason: "missing-config",
    message: "Daily Note configuration is required",
  });

  assert.deepEqual(DEFAULT_DAILY_NOTE_CONFIGURATION, {
    folder: "",
    format: "YYYY-MM-DD",
  });
  assert.equal(Object.isFrozen(DEFAULT_DAILY_NOTE_CONFIGURATION), true);
  assert.equal(
    resolvedPath(date(2026, 8, 28), DEFAULT_DAILY_NOTE_CONFIGURATION),
    "2026-08-28.md",
  );
});

test("WSR-DN-002 normalizes one vault-relative md path and supports nested formats", () => {
  assert.equal(
    resolvedPath(date(2026, 8, 28), {
      folder: "Journal\\Daily//",
      format: "YYYY/MM/DD",
    }),
    "Journal/Daily/2026/08/28.md",
  );
  assert.equal(
    resolvedPath(date(2026, 1, 2), {
      folder: "",
      format: "YYYY/MM/[day-]DD",
    }),
    "2026/01/day-02.md",
  );
});

test("WSR-DN-003 round-trips root and nested logical dates across month/year rollover", () => {
  const configurations: readonly DailyNoteConfiguration[] = [
    DEFAULT_DAILY_NOTE_CONFIGURATION,
    { folder: "Calendar", format: "YYYY/MM/DD" },
    { folder: "Calendar", format: "YYYY/M/D" },
  ];
  const dates = [date(2024, 2, 29), date(2026, 12, 31), date(2027, 1, 1)];

  for (const configuration of configurations) {
    for (const logicalDate of dates) {
      const path = resolvedPath(logicalDate, configuration);
      const parsed = parseDailyNotePath(path, configuration);
      assert.equal(parsed.ok, true, JSON.stringify({ configuration, logicalDate, parsed }));
      if (parsed.ok) assert.deepEqual(parsed.logicalDate, logicalDate);
    }
  }
});

test("WSR-DN-004 rejects invalid dates, paths, formats, and duplicate extensions", () => {
  const invalidCases = [
    [date(2025, 2, 29), DEFAULT_DAILY_NOTE_CONFIGURATION],
    [date(2026, 13, 1), DEFAULT_DAILY_NOTE_CONFIGURATION],
    [date(2026, 8, 28), null as unknown as DailyNoteConfiguration],
    [date(2026, 8, 28), { folder: "../Daily", format: "YYYY-MM-DD" }],
    [date(2026, 8, 28), { folder: "/Daily", format: "YYYY-MM-DD" }],
    [date(2026, 8, 28), { folder: "Daily", format: "YYYY:MM:DD" }],
    [date(2026, 8, 28), { folder: "Daily", format: "YYYY-MM-DD[.md]" }],
    [date(2026, 8, 28), { folder: "Daily", format: "YYYY-MM-dd" }],
    [date(2026, 8, 28), { folder: "Daily", format: "YYYY//MM/DD" }],
    [date(2026, 8, 28), { folder: "CON", format: "YYYY-MM-DD" }],
    [date(2026, 8, 28), { folder: "Daily.", format: "YYYY-MM-DD" }],
    [date(2026, 8, 28), { folder: "Daily ", format: "YYYY-MM-DD" }],
    [date(2026, 8, 28), { folder: "", format: "[NUL]/YYYY-MM-DD" }],
    [date(2026, 8, 28), { folder: "", format: "YYYY-MM-DD[.]" }],
  ] as const;

  for (const [logicalDate, configuration] of invalidCases) {
    const result = resolveDailyNotePath(logicalDate, configuration);
    assert.equal(result.ok, false, JSON.stringify({ logicalDate, configuration, result }));
    if (!result.ok) assert.equal(result.reason, "invalid-config");
  }
});

test("WSR-DN-005 rejects ambiguous or colliding date formats", () => {
  const formats = [
    "MM-DD",
    "YYYY-DD",
    "YYYY-MM",
    "YY-MM-DD",
    "YYYY-MD",
    "M[1]D-YYYY",
    "YYYY-[2]M-D",
  ];

  for (const format of formats) {
    const result = resolveDailyNotePath(date(2026, 8, 28), { folder: "Daily", format });
    assert.equal(result.ok, false, JSON.stringify(result));
    if (!result.ok) assert.equal(result.reason, "ambiguous-config", format);
  }
});

test("WSR-DN-006 parsing rejects noncanonical and unrelated paths", () => {
  const configuration = { folder: "Daily", format: "YYYY/MM/DD" };

  for (const path of [
    "Other/2026/08/28.md",
    "Daily/2026/8/28.md",
    "Daily/2026/08/28.txt",
    "Daily//2026/08/28.md",
  ]) {
    const result = parseDailyNotePath(path, configuration);
    assert.equal(result.ok, false, path);
  }

  for (const [path, portableConfiguration] of [
    ["CON/2026-08-28.md", { folder: "CON", format: "YYYY-MM-DD" }],
    ["2026-08-28..md", { folder: "", format: "YYYY-MM-DD[.]" }],
  ] as const) {
    const result = parseDailyNotePath(path, portableConfiguration);
    assert.equal(result.ok, false, path);
    if (!result.ok) assert.equal(result.reason, "invalid-config", path);
  }

  const anotherDate = parseDailyNotePath("Daily/2026/08/29.md", configuration);
  assert.equal(anotherDate.ok, true);
  if (anotherDate.ok) assert.deepEqual(anotherDate.logicalDate, date(2026, 8, 29));
});

test("century leap-year rules and unsupported Moment token runs (MMMM/DDDD) fail closed", () => {
  const nonLeapCentury = resolveDailyNotePath(date(1900, 2, 29), DEFAULT_DAILY_NOTE_CONFIGURATION);
  assert.equal(nonLeapCentury.ok, false);
  if (!nonLeapCentury.ok) assert.equal(nonLeapCentury.reason, "invalid-config");

  const quadCentury = resolveDailyNotePath(date(2000, 2, 29), DEFAULT_DAILY_NOTE_CONFIGURATION);
  assert.equal(quadCentury.ok, true);
  if (quadCentury.ok) assert.equal(quadCentury.path, "2000-02-29.md");

  for (const format of ["YYYY-MMMM-DD", "YYYY-MMM-DD", "YYYY-DDDD-MM", "YYYYY-MM-DD"]) {
    const res = resolveDailyNotePath(date(2026, 8, 28), { folder: "", format });
    assert.equal(res.ok, false, format);
    if (!res.ok) assert.equal(res.reason, "invalid-config", format);
  }
});
