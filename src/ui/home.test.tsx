import { expect, test } from "bun:test";
import type { Config } from "../config/config";
import { defaults } from "../config/config";
import type { Snapshot } from "../model/types";
import type { TimelineEvent } from "../store/events";
import { History } from "../store/history";
import {
  emptySnapshot,
  escapedSnapshot,
  everyCauseSnapshot,
  groupSnapshot,
  laneSnapshot,
  processSnapshot,
  serviceSnapshot,
} from "../test/fixture";
import {
  cellStyle,
  isChildLine,
  mount,
  overflowing,
  selectedRow,
  sortMarks,
  underMarked,
} from "../test/harness";
import { present } from "../test/present";
import { attention, cardDetail } from "./attention";
import {
  detailWidth,
  keyLabel,
  panelWidth,
  screenPad,
  screenWidth,
  sideWidth,
} from "./chrome";
import { osc52 } from "./clipboard";
import { wrapLines } from "./columns";
import { gap } from "./format";
import type { HomeItem } from "./home";
import { homeItems, homeTarget, recentChanges } from "./home";
import { homeRegions } from "./regions";
import { ui } from "./theme";
import { eventKey } from "./timeline";
import { sideGap } from "./widgets";

test("Home lists every concern first, then the busiest agents, capped", () => {
  const c = defaults();
  const s = everyCauseSnapshot(c);
  s.lanes = [
    ...s.lanes,
    ...Array.from({ length: 6 }, (_, i) =>
      laneSnapshot({ id: `x${i}`, name: `x${i}`, cpu: 100 + i }),
    ),
  ];
  const items = attention(s, c, { basePath: ["/usr/bin"] });
  const rows = homeItems(items, s);
  expect(rows.slice(0, items.length).every((r) => r.kind === "concern")).toBe(
    true,
  );
  const agents = rows.slice(items.length);
  expect(agents.length).toBe(5);
  expect(agents.map((r) => (r.kind === "agent" ? r.lane.name : ""))).toEqual([
    "x5",
    "x4",
    "x3",
    "x2",
    "x1",
  ]);
  expect(homeItems([], emptySnapshot())).toEqual([]);
});

test("Home lists the newest changes first, and each opens the moment it names", () => {
  const s = emptySnapshot();
  s.lanes = [laneSnapshot()];
  // The Timeline hands its list newest first, and Home takes the head of it.
  const changes: TimelineEvent[] = [5, 4, 3, 2, 1].map((n) => ({
    time: n * 1000,
    kind: "lane-start" as const,
    subject: `lane-${n}`,
    subjectId: `lane-${n}`,
    cause: "" as const,
    names: {},
    values: {},
  }));
  const rows = homeItems([], s, 5, changes);
  const listed = rows.flatMap((row) =>
    row.kind === "change" ? [row.event.time] : [],
  );
  expect(listed).toEqual([5000, 4000, 3000]);
  expect(listed.length).toBe(recentChanges);
  // Concerns come first, then the changes, then the agents.
  expect(rows.map((row) => row.kind)).toEqual([
    "change",
    "change",
    "change",
    "agent",
  ]);
  // Opening one asks for that moment and for which change at it. Every change
  // found in one sample carries that sample's time, so the time alone would
  // name the first of them however far down the reader had moved.
  const first = present(rows[0], "first Home row");
  expect(first.kind).toBe("change");
  if (first.kind !== "change") throw new Error("no change row to open");
  expect(homeTarget(first)).toEqual({
    kind: "time",
    at: 5000,
    id: eventKey(first.event),
  });
  expect(homeTarget(present(rows[3], "agent row"))).toEqual({
    kind: "lane",
    id: present(s.lanes[0], "the snapshot's lane").id,
  });
  // With no changes recorded, the section lists none rather than inventing one.
  expect(homeItems([], s, 5).some((row) => row.kind === "change")).toBe(false);
});

test("a brief launcher is quiet and an older unverified install adds only a note", async () => {
  const c = defaults();
  const s = emptySnapshot();
  const lane = laneSnapshot({ unconfined: true, pids: [40, 41], age: 3600 });
  const agent = processSnapshot({
    group: "/session.slice/desktop.scope",
    age: 3,
  });
  const candidate = processSnapshot({
    pid: 41,
    group: agent.group,
    age: 3,
    tool: null,
    unconfirmedTool: "codex",
    command: ["bash", "/home/user/.local/bin/codex", "app-server"],
    unconfirmedPath: "/home/user/.local/bin/codex",
  });
  s.lanes = [lane];
  s.procs = [agent, candidate];
  const t = await mount(s, c);
  try {
    await t.press("1");
    expect(t.frame()).toContain("nothing needs attention");
    expect(t.frame()).not.toContain("cannot verify");
    expect(t.frame()).not.toContain("without its usual limits");
    const older = { ...candidate, age: c.pressureHoldSeconds + 1 };
    await t.update({ ...s, time: s.time + 1000, procs: [agent, older] });
    expect(t.frame()).toContain(
      "Note vsys cannot verify where codex is installed",
    );
    expect(t.frame()).toContain("nothing needs attention");
    expect(t.frame()).not.toContain("Warning vsys");
    await t.update({
      ...s,
      time: s.time + 2000,
      procs: [{ ...agent, age: older.age }, older],
    });
    expect(t.frame()).toContain("1 concern");
    expect(t.frame()).toContain("without its usual limits");
    expect(t.frame()).not.toContain("2 concerns");
  } finally {
    await t.close();
  }
});

test("an 80-column Home shortens a folder before dropping the wait period", async () => {
  const s = emptySnapshot();
  s.lanes = [
    laneSnapshot({
      cwd: "/work/feature-authentication-rewrite",
      memoryPressure: 34.6,
    }),
  ];
  const t = await mount(s, defaults(), { width: 80, height: 24 });
  try {
    await t.settle();
    expect(t.frame()).toContain(
      "feat… PID 40 waited for memory 35% of the time over the last 10 seconds.",
    );
  } finally {
    await t.close();
  }
});

test.each([
  { count: 2, shown: 2 },
  { count: 32, shown: 3 },
])(
  "Home keeps the actions visible for $count waits at 80×31",
  async ({ count, shown }) => {
    const s = emptySnapshot();
    s.lanes = Array.from({ length: count }, (_, i) =>
      laneSnapshot({
        id: `agents.slice/worker-${i}.scope`,
        cwd: `/work/vgs-${2935 + i}`,
        mainPid: 100 + i,
        ioPressure: 40,
      }),
    );
    const t = await mount(s, defaults(), { width: 80, height: 31 });
    try {
      await t.settle();
      const text = t
        .frame()
        .split("\n")
        .map((row) => row.slice(0, -2))
        .join(" ")
        .replace(/[ │]+/g, " ");
      expect(text).toContain(
        "Next Open Agents and check what else is using the disk.",
      );
      expect(text).toContain("Enter opens Agents");
      expect(text.match(/waited for the disk/g)).toHaveLength(shown);
      for (let i = 0; i < shown; i++)
        expect(text).toContain(
          `VGS-${2935 + i} PID ${100 + i} waited for the disk 40% of the time over the last 10 seconds.`,
        );
      if (shown === count) {
        expect(text).not.toContain("Agents lists every worker.");
      } else {
        expect(text).toContain(
          `And ${count - shown} more. Agents lists every worker.`,
        );
      }
    } finally {
      await t.close();
    }
  },
);

test("Home keeps the selected concern in view and opens its agent", async () => {
  const c = defaults();
  // One card per cause, so the list is grouped and still long enough to scroll.
  const s = everyCauseSnapshot(c);
  const t = await mount(s, c, { width: 80, height: 27 });
  try {
    await t.ui.renderOnce();
    const cards = attention(s, c);
    expect(cards.length).toBeGreaterThan(10);
    // Only the selected card shows its next step; the rest stay one row.
    expect(
      t
        .frame()
        .split("\n")
        .filter((row) => row.includes("Next")).length,
    ).toBe(1);
    for (let i = 0; i < cards.length - 1; i++) await t.press("down");
    expect(t.frame()).toContain("/scratch");
    expect(t.frame().split("\n")[0]).toContain("vsys");
    // A title longer than its row is cut with the mark, not at the edge.
    const swap = t
      .frame()
      .split("\n")
      .find((row) => row.includes("desktop may respond slowly"));
    expect(swap?.trimEnd().endsWith("…")).toBe(true);
    for (let i = 0; i < cards.length - 1; i++) await t.press("up");
    await t.press("enter");
    expect(t.frame()).toContain("escaped");
    expect(t.frame()).toContain("PID 40");
  } finally {
    await t.close();
  }
});

test("the copy key puts the selected card's command on the clipboard", async () => {
  const c = defaults();
  const s = everyCauseSnapshot(c);
  const items = attention(s, c);
  const index = items.findIndex((item) => item.command !== undefined);
  const command = present(items[index], "a card with a command").command;
  const t = await mount(s, c, { width: 160, height: 45 });
  try {
    for (let i = 0; i < index; i++) await t.press("j");
    await t.press("y");
    expect(t.written).toEqual([osc52(command ?? "")]);
    // The notice names where the text went and what silence means, because
    // OSC 52 is a request to the terminal that vsys cannot confirm.
    expect(t.frame()).toContain("Copied to the clipboard");
    expect(t.frame()).toContain("OSC 52");
    // A card with no command copies nothing rather than an empty clipboard.
    const bare = items.findIndex(
      (item, i) => i > index && item.command === undefined,
    );
    expect(bare).toBeGreaterThanOrEqual(0);
    for (let i = index; i < bare; i++) await t.press("j");
    await t.press("y");
    expect(t.written.length).toBe(1);
    expect(t.frame()).toContain("no command to copy");
  } finally {
    await t.close();
  }
});

test("a wide terminal puts the concerns and the agents side by side", async () => {
  const c = defaults();
  const s = everyCauseSnapshot(c);
  const wide = await mount(s, c, { width: 180, height: 44 });
  try {
    await wide.press("1");
    const heading = wide
      .frame()
      .split("\n")
      .find((line) => line.includes("Needs attention"));
    // One row carries two headings, so the columns sit beside each other:
    // what is wrong now on the left, what happened and who is busy on the right.
    expect(heading).toContain("Recent changes");
    expect(wide.frame()).toContain("Busiest agents");
  } finally {
    await wide.close();
  }
  // Below the width they stack, and the headings sit on separate rows.
  const tall = await mount(s, c, { width: 120, height: 45 });
  try {
    await tall.press("1");
    const lines = tall.frame().split("\n");
    const heading = lines.find((line) => line.includes("Needs attention"));
    expect(heading).not.toContain("Recent changes");
    expect(lines.some((line) => line.includes("Recent changes"))).toBe(true);
    expect(lines.some((line) => line.includes("Busiest agents"))).toBe(true);
  } finally {
    await tall.close();
  }
});

test("opening a concern lands on the row the card names", async () => {
  const c = defaults();
  const s = everyCauseSnapshot(c);
  const items = attention(s, c);
  const t = await mount(s, c, { width: 160, height: 44 });
  try {
    await t.press("1");
    // The scratch card names /scratch and opens Storage on it.
    const at = items.findIndex((item) => item.id === "scratch");
    expect(at).toBeGreaterThan(-1);
    for (let i = 0; i < at; i++) await t.press("j");
    await t.press("enter");
    expect(t.frame()).toContain("Written since boot");
    expect(selectedRow(t.frame())).toContain("/scratch");
  } finally {
    await t.close();
  }
  // The memory-threshold card names a group and opens Resources on it.
  const g = await mount(s, c, { width: 160, height: 44 });
  try {
    await g.press("1");
    const at = items.findIndex((item) => item.id === "memory-high");
    for (let i = 0; i < at; i++) await g.press("j");
    await g.press("enter");
    expect(g.frame()).toContain("Groups");
    expect(selectedRow(g.frame())).toContain("h");
  } finally {
    await g.close();
  }
});

test("Home opens with the most urgent row selected", async () => {
  const c = defaults();
  const busy = everyCauseSnapshot(c);
  const t = await mount(busy, c, { width: 180, height: 44 });
  try {
    await t.press("1");
    // With a concern open, the selection is that concern, not an agent. The
    // two columns share a row, so the line carries the agent heading too.
    expect(selectedRow(t.frame())).toContain(
      present(attention(busy, c)[0], "the busy concern").title,
    );
  } finally {
    await t.close();
  }
  const calm = emptySnapshot();
  calm.lanes = [
    laneSnapshot({ id: "slow", name: "lane-slow", cpu: 1 }),
    laneSnapshot({ id: "busy", name: "lane-busy", cpu: 90 }),
  ];
  const quiet = await mount(calm, c, { width: 160, height: 44 });
  try {
    await quiet.press("1");
    expect(attention(calm, c)).toEqual([]);
    expect(quiet.frame()).toContain("Healthy");
    expect(selectedRow(quiet.frame())).toContain("lane-busy");
  } finally {
    await quiet.close();
  }
  // Between the two: no concern, but something changed. The change is what
  // the reader has not seen, so it is what the selection opens on.
  const h = new History(c);
  h.add(emptySnapshot(1000));
  const moved = { ...calm, time: 2000 };
  h.add(moved);
  const changed = await mount(
    moved,
    c,
    { width: 160, height: 44 },
    {
      history: h,
    },
  );
  try {
    await changed.press("1");
    expect(attention(moved, c)).toEqual([]);
    expect(selectedRow(changed.frame())).toContain("Lane started");
    expect(selectedRow(changed.frame())).not.toContain("lane-busy ");
  } finally {
    await changed.close();
  }
});

test.each([{ failed: false }, { failed: true }])(
  "Home build tile preserves process read failure: $failed",
  async ({ failed }) => {
    const c = defaults();
    const s = emptySnapshot();
    if (failed) s.errors = [{ source: c.procRoot, message: "EACCES" }];
    s.processRead = failed ? "incomplete" : "complete";
    const t = await mount(s, c, { width: 220, height: 30 });
    try {
      await t.press("1");
      const lines = t.frame().split("\n");
      const heading = lines.findIndex(
        (line) => line.includes("CPU wait") && line.includes("Builds"),
      );
      expect(heading).toBeGreaterThan(-1);
      const start = present(lines[heading], "tile headings").indexOf("Builds");
      const value = present(lines[heading + 1], "build count")
        .slice(start)
        .trim();
      const detail = present(lines[heading + 3], "build detail")
        .slice(start)
        .trim();
      expect(value).toBe(`${failed ? gap : "0"} of ${s.system.cores} cores`);
      expect(detail).toBe(failed ? `${gap} · ${gap}` : "0 linkers · 0 lanes");
    } finally {
      await t.close();
    }
  },
);

test("the arrow keys reach the tiles and open the screen behind one", async () => {
  const c = defaults();
  const s = emptySnapshot();
  s.lanes = [laneSnapshot({ name: "lane-a" })];
  s.groups = [groupSnapshot()];
  const rows: [string[], string][] = [
    // CPU and Memory break down under Resources, Disk under Storage, Builds
    // under Builds. Left moves back one tile rather than leaving the row.
    [[], "Groups"],
    [["right"], "Groups"],
    [["right", "right"], "Written since boot"],
    [["right", "right", "right"], "Lanes building"],
    [["right", "right", "right", "left"], "Written since boot"],
  ];
  for (const [arrows, lands] of rows) {
    const t = await mount(s, c, { width: 160, height: 30 });
    try {
      await t.press("1");
      // The region key reaches the tile row; the arrows move along it.
      await t.press(c.keys.previous);
      for (const arrow of arrows) await t.press(arrow);
      await t.press("enter");
      expect({ arrows, on: t.frame().includes(lands) }).toEqual({
        arrows,
        on: true,
      });
    } finally {
      await t.close();
    }
  }
  // The region key leaves the tiles, so Enter opens a row again rather than a
  // screen behind a tile.
  const back = await mount(s, c, { width: 160, height: 30 });
  try {
    await back.press("1");
    await back.press(c.keys.previous);
    await back.press(c.keys.next);
    await back.press("enter");
    expect(back.frame()).toContain("lane-a");
    expect(back.frame()).not.toContain("Groups");
  } finally {
    await back.close();
  }
});

test("the region key and the arrows move across all four Home regions, and the focused one says so", async () => {
  const c = defaults();
  // The forward and back keys, then the screen Enter opens once back has left
  // the lists for the tiles. The region key lands on the first tile, CPU wait,
  // behind which is Resources; left arrives at the last, Builds.
  const pairs: [string, string, string][] = [
    [c.keys.next, c.keys.previous, "Groups"],
    ["right", "left", "Lanes building"],
    [c.keys.right, c.keys.left, "Lanes building"],
  ];
  for (const [forward, back, behind] of pairs) {
    const { s, h } = everyRegion(c);
    const t = await mount(s, c, { width: 180, height: 44 }, { history: h });
    try {
      await t.press("1");
      // The key pressed, then the titles drawn in the accent colour, and how
      // many rules beside a title are undimmed. Home opens on a concern; the
      // last region holds rather than wrapping; the tiles light no list title.
      const steps: [string | null, string[], number][] = [
        [null, ["Needs attention"], 1],
        [forward, ["Recent changes"], 1],
        [forward, ["Busiest agents"], 1],
        [forward, ["Busiest agents"], 1],
        [back, ["Recent changes"], 1],
        [back, ["Needs attention"], 1],
        [back, [], 0],
      ];
      for (const [key, lit, rules] of steps) {
        if (key) await t.press(key);
        expect({ forward, key, ...focusMarks(t) }).toEqual({
          forward,
          key,
          lit,
          rules,
        });
      }
      // On the tiles, Enter opens the screen behind one.
      await t.press("enter");
      expect({ forward, on: t.frame().includes(behind) }).toEqual({
        forward,
        on: true,
      });
    } finally {
      await t.close();
    }
  }
  // With no row in any list the tiles hold the focus: no list title is lit,
  // and the arrows and Enter act on the tiles.
  const idle = await mount(emptySnapshot(), c, { width: 180, height: 44 });
  try {
    await idle.press("1");
    expect(focusMarks(idle)).toEqual({ lit: [], rules: 0 });
    await idle.press("right");
    await idle.press("right");
    await idle.press("enter");
    expect(idle.frame()).toContain("Written since boot");
  } finally {
    await idle.close();
  }
});

/** A Home with a row in every region: concerns, a recent change, agents. */
function everyRegion(c: Config) {
  const { h, snapshot } = withChange(c);
  const s = everyCauseSnapshot(c);
  s.time = snapshot.time;
  s.lanes = [...s.lanes, laneSnapshot({ id: "z", name: "lane-z", cpu: 90 })];
  return { s, h };
}

const regionTitles = ["Needs attention", "Recent changes", "Busiest agents"];
/**
 * What says which Home region holds the focus: the region titles drawn in the
 * accent colour, one entry per drawn span, and the count of undimmed rules on
 * the lines that carry a title.
 */
function focusMarks(t: Awaited<ReturnType<typeof mount>>) {
  const titled = t.ui
    .captureSpans()
    .lines.filter((line) =>
      line.spans.some((span) =>
        regionTitles.some((title) => span.text.includes(title)),
      ),
    )
    .flatMap((line) => line.spans);
  return {
    lit: titled
      .filter((span) => span.fg.equals(ui.accent))
      .flatMap((span) =>
        regionTitles.filter((title) => span.text.includes(title)),
      ),
    rules: titled.filter(
      (span) => span.text.includes("─") && (span.attributes & ui.dim) === 0,
    ).length,
  };
}

/**
 * A history holding a lane start, then a quiet sample after it. The change is
 * older than the newest sample, so the cursor a change asks for is not the
 * cursor the screen would take on its own.
 */
function withChange(c: Config) {
  const h = new History(c);
  h.add(emptySnapshot(1000));
  const change = emptySnapshot(2000);
  change.lanes = [laneSnapshot({ id: "a", name: "lane-a" })];
  h.add(change);
  const latest = { ...change, time: 3000 };
  h.add(latest);
  return { h, snapshot: latest };
}

test("Home lists what changed and opening one lands on Timeline at that moment", async () => {
  const c = defaults();
  const { h, snapshot } = withChange(c);
  const t = await mount(
    snapshot,
    c,
    { width: 180, height: 44 },
    { history: h },
  );
  try {
    await t.press("1");
    const frame = t.frame();
    expect(frame).toContain("Recent changes");
    expect(frame).toContain("Lane started");
    // The newest change is the first row of the section.
    const rows = frame.split("\n");
    const first = rows.findIndex((row) => row.includes("Recent changes"));
    expect(rows[first + 1]).toContain("Lane started");
    // With no concern open, the newest change is the selected row already.
    await t.press("enter");
    const timeline = t.frame();
    expect(timeline).toContain("What changed");
    // The cursor sits on the change, not on the newest sample it would take.
    expect(timeline).toContain(`cursor ${new Date(2000).toLocaleString()}`);
    expect(timeline).not.toContain(`cursor ${new Date(3000).toLocaleString()}`);
    expect(selectedRow(timeline)).toContain(
      new Date(2000).toLocaleTimeString(),
    );
  } finally {
    await t.close();
  }
});

test("clicking a tile opens the screen its key opens", async () => {
  const c = defaults();
  const s = emptySnapshot();
  s.lanes = [laneSnapshot({ name: "lane-a" })];
  s.groups = [groupSnapshot()];
  // The click lands on the same target the arrow keys reach, because both
  // read `meterView`. The tile is found by its own caption, so the test does
  // not repeat the layout's arithmetic.
  const rows: [string, string][] = [
    ["CPU wait", "Groups"],
    ["Memory", "Groups"],
    ["Disk wait", "Written since boot"],
    ["Builds", "Lanes building"],
  ];
  for (const [label, lands] of rows) {
    const t = await mount(s, c, { width: 160, height: 30 });
    try {
      await t.press("1");
      const lines = t.frame().split("\n");
      const row = lines.findIndex(
        (line) => line.includes("CPU wait") && line.includes("Builds"),
      );
      expect(row).toBeGreaterThan(-1);
      await t.click(present(lines[row], "concern row").indexOf(label), row);
      expect({ label, on: t.frame().includes(lands) }).toEqual({
        label,
        on: true,
      });
    } finally {
      await t.close();
    }
  }
});

test("Home counts the alerts that open while it runs", async () => {
  const c = { ...defaults(), pressureHoldSeconds: 0 };
  const h = new History(c);
  const quiet = emptySnapshot(1000);
  h.add(quiet);
  const t = await mount(quiet, c, { width: 160, height: 44 }, { history: h });
  try {
    await t.press("1");
    // Nothing has happened yet, and the baseline sample is not counted.
    expect(t.frame()).toContain("0 alerts opened since vsys started");
    // A lane escapes its slice, which opens an alert. The sample reaches the
    // running dashboard the way collection delivers it.
    const firing = emptySnapshot(2000);
    firing.lanes = [
      laneSnapshot({ id: "e.scope", name: "escaped", unconfined: true }),
    ];
    h.add(firing);
    await t.update(firing);
    expect(t.frame()).toContain("1 alert opened since vsys started");
    // A second sample with a second cause adds to it rather than replacing it.
    const worse = emptySnapshot(3000);
    worse.lanes = [
      laneSnapshot({ id: "e.scope", name: "escaped", unconfined: true }),
      laneSnapshot({ id: "c.scope", name: "capped", dangerous: true }),
    ];
    h.add(worse);
    await t.update(worse);
    expect(t.frame()).toContain("2 alerts opened since vsys started");
  } finally {
    await t.close();
  }
});

test("Home counts an alert once when the clock steps back and recovers", async () => {
  const c = { ...defaults(), pressureHoldSeconds: 0 };
  const h = new History(c);
  const quiet = emptySnapshot(1000);
  h.add(quiet);
  const t = await mount(quiet, c, { width: 160, height: 44 }, { history: h });
  try {
    await t.press("1");
    const firing = (time: number) => {
      const s = emptySnapshot(time);
      s.lanes = [
        laneSnapshot({ id: "e.scope", name: "escaped", unconfined: true }),
      ];
      return s;
    };
    for (const time of [3000, 1500, 3500]) {
      // The frame at 1500 is behind the alert's sample, and history keeps it
      // out; the one at 3500 is the clock past that sample again.
      const s = firing(time);
      h.add(s);
      await t.update(s);
      expect(t.frame()).toContain("1 alert opened since vsys started");
    }
  } finally {
    await t.close();
  }
});

test("Home marks one focus at a time, on every kind of row it lists", async () => {
  const c = { ...defaults(), pressureHoldSeconds: 0 };
  // Keep every Home row kind in the fixture so selection and focus checks cover
  // concerns, changes and agents.
  const h = new History(c);
  h.add(emptySnapshot(1000));
  const s = everyCauseSnapshot(c);
  s.time = 2000;
  h.add(s);
  const rows = homeItems(
    attention(s, c),
    s,
    5,
    h.events(s.time, c.historyHours * 3600000),
  );
  const kinds = ["concern", "change", "agent"] as const;
  for (const kind of kinds)
    expect({ kind, present: rows.some((row) => row.kind === kind) }).toEqual({
      kind,
      present: true,
    });
  for (const kind of kinds) {
    const t = await mount(s, c, { width: 160, height: 44 }, { history: h });
    try {
      await t.press("1");
      // Each kind is a region of its own, reached by the region key.
      const region = kinds.indexOf(kind);
      for (let i = 0; i < region; i++) await t.press(c.keys.next);
      expect({ kind, lit: focusMarks(t).lit }).toEqual({
        kind,
        lit: [present(regionTitles[region], `${kind} region title`)],
      });
      // The rows hold the focus, so this row is marked.
      expect({ kind, marked: selectedRow(t.frame()) !== "" }).toEqual({
        kind,
        marked: true,
      });
      // Moving onto a tile takes the focus with it. A row marked here would
      // say one thing while Enter opened another. The tiles are the first
      // region, and the region key holds there once it arrives.
      for (let i = 0; i < kinds.length; i++) await t.press(c.keys.previous);
      expect({ kind, marked: selectedRow(t.frame()) !== "" }).toEqual({
        kind,
        marked: false,
      });
      // And moving back off the tiles restores it.
      await t.press(c.keys.next);
      expect({ kind, marked: selectedRow(t.frame()) !== "" }).toEqual({
        kind,
        marked: true,
      });
    } finally {
      await t.close();
    }
  }
  // The selected concern's detail follows the same rule, and so does copy:
  // while a tile holds the focus there is no row for either to act on.
  const t = await mount(s, c, { width: 160, height: 44 }, { history: h });
  try {
    await t.press("1");
    expect(t.frame()).toContain("Next ");
    // The region key steps back to the tiles.
    await t.press(c.keys.previous);
    expect(t.frame()).not.toContain("Next ");
    await t.press("y");
    expect(t.frame()).toContain("no command to copy");
  } finally {
    await t.close();
  }
});

test("Home opens the row the reader chose after the list moves under it", async () => {
  const c = { ...defaults(), pressureHoldSeconds: 0 };
  /** A history holding one sample that carries all three Home row kinds. */
  const fresh = () => {
    const h = new History(c);
    h.add(emptySnapshot(1000));
    const s = everyCauseSnapshot(c);
    s.time = 2000;
    h.add(s);
    return { h, s };
  };
  const seed = fresh();
  const rows = homeItems(
    attention(seed.s, c),
    seed.s,
    5,
    seed.h.recentEvents(seed.s.time, recentChanges),
  );
  const firstOf = (kind: HomeItem["kind"]) =>
    rows.findIndex((row) => row.kind === kind);
  const lastOf = (kind: HomeItem["kind"]) =>
    rows.length - 1 - [...rows].reverse().findIndex((row) => row.kind === kind);
  /** A sample carrying a new lane, which records a change and adds an agent. */
  const arrives = (s: Snapshot): Snapshot => ({
    ...s,
    time: 3000,
    lanes: [...s.lanes, laneSnapshot({ id: "new.scope", name: "newcomer" })],
  });
  /** A sample where CPU pressure is gone, so that card leaves the list. */
  const clears = (s: Snapshot): Snapshot => ({
    ...s,
    time: 3000,
    system: {
      ...s.system,
      pressure: {
        ...s.system.pressure,
        cpu: { some: 0, full: 0, total: 0 },
      },
    },
  });
  // One case per row kind. Home mixes three and each list moves in its own
  // way, so each kind is chosen, moved under and opened on its own: a rule
  // written per kind reaches only the kinds someone remembered.
  /** The agent screen opens on one lane and names it above everything else. */
  const laneTitle = (frame: string) => (frame.split("\n")[2] ?? "").trim();
  const cases = [
    // The scratch card is the last concern, so the card above it clearing
    // moves it up a row.
    {
      kind: "concern" as const,
      at: lastOf("concern"),
      later: clears,
      opens: "/scratch",
      reads: selectedRow,
    },
    // A new lane records a change, and a change lands above every change
    // already listed.
    {
      kind: "change" as const,
      at: firstOf("change"),
      later: arrives,
      opens: "escaped",
      reads: selectedRow,
    },
    // The same lane adds an agent row, and agents sort by id, so it lands
    // above the last of them.
    {
      kind: "agent" as const,
      at: lastOf("agent"),
      later: arrives,
      opens: "writer",
      reads: laneTitle,
    },
  ];
  for (const { kind, at, later, opens, reads } of cases) {
    // Up and down move inside one list and the region key moves to the next,
    // so a row is reached by its region and its offset within it.
    const region = ["concern", "change", "agent"].indexOf(kind);
    const offset = at - firstOf(kind);
    // Standing still: the presses reach the intended row, and opening it lands
    // on what that row names. This is what the moved list has to preserve.
    const still = fresh();
    const t = await mount(
      still.s,
      c,
      { width: 160, height: 44 },
      { history: still.h },
    );
    try {
      await t.press("1");
      for (let i = 0; i < region; i++) await t.press(c.keys.next);
      for (let i = 0; i < offset; i++) await t.press("j");
      await t.press("enter");
      expect({ kind, on: reads(t.frame()) }).toEqual({
        kind,
        on: expect.stringContaining(opens) as unknown as string,
      });
    } finally {
      await t.close();
    }
    // Moving: a sample lands while the reader sits on that row and puts
    // something above it. Enter has to open the row the reader chose, not
    // whatever took its place.
    const shifting = fresh();
    const m = await mount(
      shifting.s,
      c,
      { width: 160, height: 44 },
      { history: shifting.h },
    );
    try {
      await m.press("1");
      for (let i = 0; i < region; i++) await m.press(c.keys.next);
      for (let i = 0; i < offset; i++) await m.press("j");
      const next = later(shifting.s);
      shifting.h.add(next);
      await m.update(next);
      await m.press("enter");
      expect({ kind, on: reads(m.frame()) }).toEqual({
        kind,
        on: expect.stringContaining(opens) as unknown as string,
      });
    } finally {
      await m.close();
    }
  }
});

test("a Home row opens the change the reader chose, not the first at its moment", async () => {
  const c = { ...defaults(), pressureHoldSeconds: 0 };
  const h = new History(c);
  h.add(emptySnapshot(1000));
  // Three lanes start in one sample, so all three changes carry time 2000.
  // A timestamp names the moment, not the change.
  const busy = emptySnapshot(2000);
  busy.lanes = ["alpha", "beta", "gamma"].map((name) =>
    laneSnapshot({ id: `${name}.scope`, name }),
  );
  h.add(busy);
  const changes = h.events(busy.time, c.historyHours * 3600000);
  expect(changes.length).toBe(3);
  expect(new Set(changes.map((e) => e.time)).size).toBe(1);
  const t = await mount(busy, c, { width: 160, height: 44 }, { history: h });
  try {
    await t.press("1");
    // Open the second of the three.
    const rows = homeItems(attention(busy, c), busy, 5, changes);
    const at = rows.findIndex((row) => row.kind === "change");
    expect(at).toBeGreaterThan(-1);
    for (let i = 0; i < at + 1; i++) await t.press("j");
    const second = present(changes[1], "second change");
    const chosen = selectedRow(t.frame());
    expect(chosen).toContain(second.subject);
    await t.press("enter");
    // Changes sharing a timestamp need distinct identities so the selected
    // change, rather than its neighbour, opens.
    expect(t.frame()).toContain("What changed");
    expect(selectedRow(t.frame())).toContain(second.subject);
  } finally {
    await t.close();
  }
});

test("a tile opens live data, not the sample the reader pinned", async () => {
  const c = defaults();
  const h = new History(c);
  const s = emptySnapshot(1000);
  s.groups = [
    groupSnapshot({ path: "busy.scope", name: "busy.scope", cpuPercent: 50 }),
  ];
  h.add(s);
  const t = await mount(s, c, { width: 160, height: 40 }, { history: h });
  try {
    await t.press("6");
    await t.press("p");
    // Timeline is not one of the pinned screens, so it says which ones are.
    expect(t.frame()).toContain("Agents, Resources, Builds and Storage show");
    await t.press("1");
    await t.press(c.keys.previous);
    await t.press("enter");
    // A tile drills down like a card does, so it clears the pin. Landing on
    // Resources with the pin still set would show the pinned sample beside a
    // Home that was live.
    expect(t.frame()).toContain("Groups");
    expect(t.frame().split("\n")[0]).toContain("● live");
  } finally {
    await t.close();
  }
});

test("no alerts opened reads as a count, not as a missing one", async () => {
  const c = defaults();
  const s = emptySnapshot();
  s.lanes = [laneSnapshot({ name: "lane-a" })];
  s.groups = [groupSnapshot()];
  const t = await mount(s, c, { width: 160, height: 44 });
  try {
    await t.press("1");
    // Nothing has gone wrong, so the count is zero. A zero that renders as
    // absence cannot be told from a count vsys never took.
    expect(t.frame()).toContain("0 alerts opened since vsys started");
  } finally {
    await t.close();
  }
});

/**
 * Two agents whose order flips the moment their CPU readings swap. Their
 * memory readings differ too, so a memory sort also reorders them.
 */
function twoAgents(topFirst: boolean) {
  const s = emptySnapshot();
  s.lanes = [
    laneSnapshot({
      id: "a",
      name: "lane-a",
      cpu: topFirst ? 90 : 10,
      rss: 1024,
    }),
    laneSnapshot({
      id: "b",
      name: "lane-b",
      cpu: topFirst ? 10 : 90,
      rss: 8192,
    }),
  ];
  s.groups = [groupSnapshot()];
  return s;
}

/** The Busiest agents rows of `twoAgents`, top first. */
const agentRows = (frame: string) =>
  frame
    .split("\n")
    .filter((line) => /lane-[ab]/.test(line))
    .map((line) => line.trim());

test("the held order keeps its rows while their numbers keep moving", async () => {
  const c = defaults();
  const t = await mount(twoAgents(true), c, { width: 160, height: 30 });
  try {
    await t.press("1");
    expect(agentRows(t.frame())[0]).toContain("lane-a");
    expect(agentRows(t.frame())[0]).toContain("90.0%");
    await t.press(c.keys.hold);
    // The section says it is holding, in the place its count sits, and no
    // heading marks a sort the held rows do not follow.
    expect(t.frame()).toContain("Busiest agents  order held");
    expect(sortMarks(t.frame())).toEqual([]);
    // The readings swap, so the sort would put lane-b on top.
    await t.update(twoAgents(false));
    const held = agentRows(t.frame());
    expect(held[0]).toContain("lane-a");
    expect(held[1]).toContain("lane-b");
    // Held is the order, never the data: the numbers are the new ones.
    expect(held[0]).toContain("10.0%");
    expect(held[1]).toContain("90.0%");
  } finally {
    await t.close();
  }
});

test("a held order is released by anything that asks for an order", async () => {
  const c = defaults();
  // What releases the hold, the sample that follows it, and the row the order
  // it releases to puts on top. The held order has lane-a on top in each.
  const releases: [string[], boolean, string][] = [
    [[c.keys.hold], false, "lane-b"],
    [["2", "1"], false, "lane-b"],
    // The sort key moves to Memory, largest first.
    [[c.keys.sort], true, "lane-b"],
    // The reverse key turns CPU to smallest first.
    [[c.keys.reverse], true, "lane-b"],
  ];
  for (const [keys, topFirst, top] of releases) {
    const t = await mount(twoAgents(true), c, { width: 160, height: 30 });
    try {
      await t.press("1");
      await t.press(c.keys.hold);
      expect(t.frame()).toContain("order held");
      for (const key of keys) await t.press(key);
      await t.update(twoAgents(topFirst));
      const frame = t.frame();
      expect({
        keys,
        held: frame.includes("order held"),
        onTop: (agentRows(frame)[0] ?? "").includes(top),
        marks: sortMarks(frame).length,
      }).toEqual({ keys, held: false, onTop: true, marks: 1 });
    } finally {
      await t.close();
    }
  }
});

test("the recap holds what happened while the reader was away for longer than the window", async () => {
  const c = defaults();
  const h = new History(c);
  h.add(emptySnapshot(1000));
  // A lane starts, and then half an hour passes with nothing further. The
  // default Timeline window is five minutes, so this change is outside it.
  const started = emptySnapshot(2000);
  started.lanes = [laneSnapshot({ id: "a.scope", name: "lane-a" })];
  h.add(started);
  // The lane keeps running, so the start is the only change there is and it
  // is half an hour old. Stopping it would put a fresh event in the window
  // and the recap would look right for the wrong reason.
  const later = { ...started, time: 2000 + 30 * 60000 };
  h.add(later);
  const t = await mount(later, c, { width: 160, height: 44 }, { history: h });
  try {
    await t.press("1");
    const frame = t.frame();
    // Recent changes must include retained events outside the current Timeline
    // window.
    expect(frame).not.toContain("Nothing has changed");
    expect(frame).toContain("lane-a");
    // And opening that row lands on it, which needs a window wide enough to
    // hold it: the five-minute window does not contain it at all.
    const at = t
      .frame()
      .split("\n")
      .findIndex((row) => row.includes("Recent changes"));
    expect(at).toBeGreaterThan(-1);
    const rows = t.frame().split("\n");
    const row = rows.findIndex((line, i) => i > at && line.includes("lane-a"));
    expect(row).toBeGreaterThan(-1);
    for (let i = 0; i < row - at - 1; i++) await t.press("j");
    await t.press("enter");
    const timeline = t.frame();
    expect(timeline).toContain("What changed");
    expect(selectedRow(timeline)).toContain("lane-a");
  } finally {
    await t.close();
  }
});

test("a memory-reclaim card opens on the scope holding the swap", async () => {
  const c = defaults();
  const s = everyCauseSnapshot(c);
  const items = attention(s, c);
  const at = items.findIndex((item) => item.id === "system-memory");
  expect(at).toBeGreaterThan(-1);
  const t = await mount(s, c, { width: 160, height: 44 });
  try {
    await t.press("1");
    for (let i = 0; i < at; i++) await t.press("j");
    await t.press("enter");
    // The card targets the scope its own copy names, rather than the Resources
    // selection already on screen.
    expect(t.frame()).toContain("Groups");
    expect(selectedRow(t.frame())).toContain("gnome");
  } finally {
    await t.close();
  }
});

test("the copy notice does not claim a silent terminal empties the clipboard", async () => {
  const c = defaults();
  const s = everyCauseSnapshot(c);
  const items = attention(s, c);
  const at = items.findIndex((item) => item.command !== undefined);
  expect(at).toBeGreaterThan(-1);
  // The toast cuts at its own width rather than wrapping, so this is wide
  // enough to draw the clause the assertion is about.
  const t = await mount(s, c, { width: 200, height: 44 });
  try {
    await t.press("1");
    for (let i = 0; i < at; i++) await t.press("j");
    await t.press("y");
    const frame = t.frame();
    // A terminal that ignores the request leaves the clipboard alone. Saying
    // a paste gives nothing sends the reader to paste stale text believing it
    // is the command they just copied.
    expect(frame).toContain("leaves the clipboard unchanged");
    expect(frame).not.toContain("pastes nothing");
  } finally {
    await t.close();
  }
});

test("a remediation command is copy text, never an action to run", async () => {
  const c = defaults();
  const s = escapedSnapshot({ lanes: 1 });
  const t = await mount(s, c, { width: 200, height: 40 });
  try {
    await t.ui.renderOnce();
    // The card offers the command as something to copy. Nothing on this screen
    // runs it, which is what keeps a read-only dashboard read-only.
    const item = attention(s, c, { basePath: ["/usr/bin"] }).find(
      (i) => i.command !== undefined,
    );
    expect(item?.command).toBeDefined();
    expect(t.frame()).toContain(`Copy ${item?.command}`);
  } finally {
    await t.close();
  }
});

test("a held row that ends drops out, and one that climbs does not push in", () => {
  const s = twoAgents(true);
  // A third agent arrives at the top of the ranking.
  s.lanes = [...s.lanes, laneSnapshot({ id: "c", name: "lane-c", cpu: 99 })];
  const agents = (held?: string[]) =>
    homeItems([], s, 5, [], held).flatMap((row) =>
      row.kind === "agent" ? [row.lane.id] : [],
    );
  expect(agents(["a", "b"])).toEqual(["a", "b"]);
  // Without a hold the ranking decides, and the newcomer leads it.
  expect(agents()).toEqual(["c", "a", "b"]);
  // One of the held lanes ends between samples.
  s.lanes = s.lanes.filter((lane) => lane.id !== "a");
  expect(agents(["a", "b"])).toEqual(["b"]);
});

test("a concern's detail is drawn as a child of its row while the row holds the focus", async () => {
  const c = defaults();
  const { s, h } = everyRegion(c);
  const t = await mount(s, c, { width: 160, height: 44 }, { history: h });
  try {
    await t.press("1");
    const lines = t.frame().split("\n");
    const row = lines.findIndex((line) => line.includes("▍▾ "));
    expect(row).toBeGreaterThan(-1);
    // The row carries the marker; the lines under it carry the rule.
    expect(isChildLine(present(lines[row], "open concern row"))).toBe(false);
    expect(isChildLine(present(lines[row + 1], "first detail row"))).toBe(true);
    // An unselected concern still says it has more inside it.
    expect(lines.some((line) => line.includes("▸ "))).toBe(true);
    // The verdict line names the same concern, so the row is the one carrying
    // a marker.
    const top = () =>
      t
        .frame()
        .split("\n")
        .find(
          (line) =>
            line.includes("runs without its usual limits") &&
            (line.includes("▸") || line.includes("▾")),
        ) ?? "";
    expect(top()).toContain("▾");
    expect(t.frame()).toContain("Next ");
    // Off the rows and onto the tiles: nothing is open under the concern, and
    // its marker says so.
    await t.press(c.keys.previous);
    expect(top()).toContain("▸");
    expect(t.frame()).not.toContain("Next ");
  } finally {
    await t.close();
  }
});

test("up and down stay inside the region in focus", async () => {
  const c = defaults();
  const { s, h } = everyRegion(c);
  const t = await mount(s, c, { width: 180, height: 44 }, { history: h });
  try {
    await t.press("1");
    expect(focusMarks(t).lit).toEqual(["Needs attention"]);
    // Two columns put two regions on one physical line, so the row is read
    // with its runs of spaces collapsed rather than column by column.
    const row = () => selectedRow(t.frame()).replace(/\s+/g, " ");
    const first = row();
    await t.press("down");
    expect(row()).not.toBe(first);
    // Far more presses than the region has rows: it holds at its last row
    // rather than walking into the next region, and at its first going up.
    for (let i = 0; i < 20; i++) await t.press("down");
    expect(focusMarks(t).lit).toEqual(["Needs attention"]);
    for (let i = 0; i < 20; i++) await t.press("up");
    expect(focusMarks(t).lit).toEqual(["Needs attention"]);
    expect(row()).toBe(first);
    // The next region is reached by a key that moves between regions.
    await t.press(c.keys.next);
    expect(focusMarks(t).lit).toEqual(["Recent changes"]);
    for (let i = 0; i < 20; i++) await t.press("down");
    expect(focusMarks(t).lit).toEqual(["Recent changes"]);
  } finally {
    await t.close();
  }
});

/** Agents and nothing else: no concern and no change, so two lists are empty. */
function agentsOnly(c: Config) {
  const s = emptySnapshot();
  s.lanes = [
    laneSnapshot({ id: "slow", name: "lane-slow", cpu: 1 }),
    laneSnapshot({ id: "busy", name: "lane-busy", cpu: 90 }),
  ];
  expect(attention(s, c)).toEqual([]);
  return s;
}

test("right from the last tile enters the first list with a row, and left returns to the last tile", async () => {
  const c = defaults();
  const t = await mount(agentsOnly(c), c, { width: 180, height: 44 });
  try {
    await t.press("1");
    expect(focusMarks(t).lit).toEqual(["Busiest agents"]);
    // The region key lands on the first tile and right walks the row. No
    // list title is lit while a tile holds the focus.
    await t.press(c.keys.previous);
    for (let i = 0; i < 3; i++) {
      await t.press("right");
      expect({ i, lit: focusMarks(t).lit }).toEqual({ i, lit: [] });
    }
    // Past the last tile, over the two empty lists, to the one with rows.
    await t.press("right");
    expect(focusMarks(t).lit).toEqual(["Busiest agents"]);
    // And back to the tile right left from: the last, whose screen is Builds.
    await t.press("left");
    expect(focusMarks(t).lit).toEqual([]);
    await t.press("enter");
    expect(t.frame()).toContain("Lanes building");
  } finally {
    await t.close();
  }
});

test("a Home region's own key lands on its first place", async () => {
  const c = defaults();
  const { s, h } = everyRegion(c);
  const t = await mount(s, c, { width: 180, height: 44 }, { history: h });
  try {
    await t.press("1");
    const row = () => selectedRow(t.frame()).replace(/\s+/g, " ");
    // The key, then the list title it lights. Each key is pressed from another
    // region, then again from lower down its own list, and both times it lands
    // on the list's first row, the row up cannot leave.
    const lists: [string, string][] = [
      [c.keys.busiest, "Busiest agents"],
      [c.keys.changes, "Recent changes"],
      [c.keys.attention, "Needs attention"],
    ];
    for (const [key, title] of lists) {
      await t.press(key);
      const landed = row();
      await t.press("up");
      expect({ key, lit: focusMarks(t).lit, row: row() }).toEqual({
        key,
        lit: [title],
        row: landed,
      });
      await t.press("down");
      await t.press(key);
      expect({ key, lit: focusMarks(t).lit, row: row() }).toEqual({
        key,
        lit: [title],
        row: landed,
      });
    }
    // Left from the first list stands on the last tile; the tiles' key moves
    // to the first, whose screen is Resources.
    await t.press("left");
    await t.press(c.keys.tiles);
    expect(focusMarks(t).lit).toEqual([]);
    await t.press("enter");
    expect(t.frame()).toContain("Groups");
    expect(t.frame()).not.toContain("Lanes building");
  } finally {
    await t.close();
  }
});

test("a key for a Home region with no rows changes nothing", async () => {
  const c = defaults();
  const t = await mount(agentsOnly(c), c, { width: 180, height: 44 });
  try {
    await t.press("1");
    // Off the first row, so a key that fell through to the first row there is
    // would show.
    await t.press("down");
    const before = t.frame();
    for (const key of [c.keys.attention, c.keys.changes]) {
      await t.press(key);
      expect({ key, same: t.frame() === before }).toEqual({ key, same: true });
    }
  } finally {
    await t.close();
  }
});

test("each Home region draws the key that jumps to it, dimmed before its name", async () => {
  // A rebound key, so what is drawn is read from the binding.
  const c = { ...defaults(), keys: { ...defaults().keys, attention: "i" } };
  const { s, h } = everyRegion(c);
  const t = await mount(s, c, { width: 180, height: 44 }, { history: h });
  try {
    await t.press("1");
    // The tile row has no heading, so its key leads the first tile's label.
    const names: [string, string][] = [
      ["t", "CPU wait"],
      ["i", "Needs attention"],
      ["g", "Recent changes"],
      ["b", "Busiest agents"],
    ];
    for (const [key, name] of names)
      expect({ name, key: cellStyle(t.ui, `${key} ${name}`, ui.dim) }).toEqual({
        name,
        key: "dim",
      });
  } finally {
    await t.close();
  }
});

test("Busiest agents sorts from its own headings, and the heading says which", async () => {
  const c = defaults();
  // One Home column, wide enough to draw all four headings the sort cycles
  // through.
  const t = await mount(twoAgents(true), c, { width: 140, height: 30 });
  try {
    await t.press("1");
    // The key pressed, the one heading it leaves marked, and the agent on
    // top. lane-a has the higher CPU and the lower memory, and a tie on state
    // falls to the lane id.
    const steps: [string | null, string, string][] = [
      [null, "↓ CPU %/core", "lane-a"],
      [c.keys.reverse, "↑ CPU %/core", "lane-b"],
      [c.keys.sort, "↑ Memory", "lane-a"],
      [c.keys.reverse, "↓ Memory", "lane-b"],
      [c.keys.reverse, "↑ Memory", "lane-a"],
      [c.keys.sort, "Agent ↑", "lane-a"],
      [c.keys.sort, "State ↑", "lane-a"],
      [c.keys.sort, "↑ CPU %/core", "lane-b"],
    ];
    for (const [key, heading, top] of steps) {
      if (key) await t.press(key);
      const frame = t.frame();
      expect({
        key,
        marks: sortMarks(frame),
        onTop: (agentRows(frame)[0] ?? "").includes(top),
      }).toEqual({ key, marks: [heading], onTop: true });
    }
  } finally {
    await t.close();
  }
  // Two Home columns leave no room for State, so a full cycle of the sort key
  // passes over it and every press lands on a heading that is drawn.
  const shed = await mount(twoAgents(true), c, { width: 160, height: 30 });
  try {
    await shed.press("1");
    const marks: string[][] = [];
    for (let i = 0; i < 3; i++) {
      await shed.press(c.keys.sort);
      marks.push(sortMarks(shed.frame()));
    }
    expect(marks).toEqual([["↓ Memory"], ["Agent ↓"], ["↓ CPU %/core"]]);
  } finally {
    await shed.close();
  }
});

test("a change row cuts with a mark, at any width, and its columns line up", async () => {
  const c = defaults();
  const h = new History(c);
  h.add(emptySnapshot(1000));
  const change = emptySnapshot(2000);
  // Subjects longer than any column they could be given, so each is cut at
  // both widths.
  change.lanes = ["a", "b"].map((id) =>
    laneSnapshot({ id, name: `lane-${id}-${"long-".repeat(40)}end` }),
  );
  h.add(change);
  const latest = { ...change, time: 3000 };
  h.add(latest);
  for (const width of [120, 180]) {
    const t = await mount(latest, c, { width, height: 30 }, { history: h });
    try {
      await t.press("1");
      const rows = t
        .frame()
        .split("\n")
        .filter((line) => /Lane started/.test(line));
      expect({ width, rows: rows.length }).toEqual({ width, rows: 2 });
      // The subject was cut, and it says so. A row that simply stopped
      // mid-word leaves a reader guessing whether that was the whole name.
      for (const row of rows)
        expect({ width, cut: row.trimEnd().slice(-8).includes("…") }).toEqual({
          width,
          cut: true,
        });
      // The kind starts at the same column on every row.
      const at = rows.map((row) => row.indexOf("Lane started"));
      expect({ width, columns: new Set(at).size }).toEqual({
        width,
        columns: 1,
      });
      // Timeline draws the same changes at its own width, cut the same way.
      // From `wideWidth` up the selected change sits in a panel right of the
      // list, so each row is read up to the list's own edge.
      await t.press("6");
      const side = sideWidth(width);
      const listEnd = width - screenPad - side - (side ? sideGap : 0);
      const listed = t
        .frame()
        .split("\n")
        .filter((line) => /Lane started/.test(line))
        .map((line) => line.slice(0, listEnd));
      expect({
        width,
        cut: listed.map((row) => row.trimEnd().endsWith("…")),
      }).toEqual({ width, cut: [true, true] });
    } finally {
      await t.close();
    }
  }
});

/** Lanes that resolve to one name, with identical readings. */
function sameName(count = 6) {
  const s = emptySnapshot();
  // Every reading identical, so nothing but an identity column can separate
  // them.
  s.lanes = Array.from({ length: count }, (_, i) =>
    laneSnapshot({
      id: `lane-${i}`,
      name: "method",
      mainPid: 3400 + i * 17,
      cpu: 40,
      rss: 1024,
      builds: { rustc: 2 },
      pids: [3400 + i * 17],
    }),
  );
  s.groups = [groupSnapshot()];
  return s;
}

/**
 * The ids the screen drew: on each row, the digits that end where the id
 * column's heading ends, so an id drawn off its column is not read. Whole
 * lines are not compared: from `wideWidth` up the side pane draws beside the
 * list, so one physical line carries a list row and side-pane text, and
 * identical rows read as different.
 */
function drawnIds(frame: string): string[] {
  const lines = frame.split("\n");
  const heading = lines.find((line) => line.includes("PID")) ?? "";
  const end = heading.indexOf("PID") + "PID".length;
  if (end < "PID".length) return [];
  return lines
    .filter((line) => line.includes("method"))
    .map((line) => line.slice(0, end).match(/\d+$/)?.[0] ?? "")
    .filter((id) => id !== "");
}

test("no list of lane names draws two rows a reader cannot tell apart", async () => {
  const c = defaults();
  const s = sameName();
  // Every view that draws lane names, by the keys that reach it: Home's
  // Busiest agents, the Agents list, the Agents table and the Builds lanes.
  // Each width is a different Agents list: the narrowest terminal the screens
  // support (80), the narrow list (99), a list that sheds its program column
  // without the side pane (106) and with it (163), and the same two keeping it
  // (120, 180).
  const views = [["1"], ["2"], ["2", c.keys.details], ["4"]];
  for (const view of views) {
    for (const width of [80, 99, 106, 120, 163, 180]) {
      const t = await mount(s, c, { width, height: 40 });
      try {
        for (const key of view) await t.press(key);
        const ids = drawnIds(t.frame());
        // The id is the only thing that can tell these rows apart, so every
        // row carries one and no two rows carry the same, and no row is wider
        // than the box the screen gives it.
        expect({
          view,
          width,
          drawn: ids.length,
          distinct: new Set(ids).size,
          cut: overflowing(t.ui, "method"),
        }).toEqual({ view, width, drawn: 6, distinct: 6, cut: [] });
      } finally {
        await t.close();
      }
    }
  }
});

test("Home keeps the name readable rather than the state column", async () => {
  const c = defaults();
  const s = sameName(2);
  // Names exactly at the floor, so a column that starved the name would cut
  // them and a reader would be left with two identical stubs.
  const long = ["method-worktree-alpha-01", "method-worktree-alpha-02"];
  s.lanes.forEach((lane, i) => {
    lane.name = present(long[i], `name for lane ${i}`);
  });
  // Two Home columns, and not enough width for the name, the id and the state
  // together: the state is what goes.
  const t = await mount(s, c, { width: 160, height: 40 });
  try {
    await t.press("1");
    const frame = t.frame();
    for (const name of long) expect(frame).toContain(name);
    const rows = frame.split("\n").filter((line) => line.includes("method-"));
    expect(new Set(rows.map((row) => row.trimEnd())).size).toBe(rows.length);
  } finally {
    await t.close();
  }
});

test("moving back to the tiles brings the tiles back on screen", async () => {
  const c = defaults();
  const { s, h } = everyRegion(c);
  // Short enough that Home does not fit whole, which is the only shape in
  // which anything can be off screen.
  const t = await mount(s, c, { width: 120, height: 22 }, { history: h });
  try {
    // A tile draws this under its number and nothing else on Home does.
    const tilesShown = () =>
      t
        .frame()
        .split("\n")
        .some(
          (row) =>
            row.trimStart().startsWith("agents ") && row.includes("desktop"),
        );
    await t.press("1");
    await t.settle();
    // Walk to the bottom of the last list, which scrolls the tiles away.
    for (let i = 0; i < 3; i++) await t.press(c.keys.next);
    for (let i = 0; i < 30; i++) await t.press("j");
    await t.settle();
    expect(tilesShown()).toBe(false);
    // Back to the tiles. The tile row holds the focus now, so it is what has
    // to be in view.
    for (let i = 0; i < 3; i++) await t.press(c.keys.previous);
    await t.settle();
    expect(tilesShown()).toBe(true);
  } finally {
    await t.close();
  }
});

test("a sample leaves a Home reader where they scrolled to", async () => {
  const c = defaults();
  const { s, h } = everyRegion(c);
  const t = await mount(s, c, { width: 120, height: 22 }, { history: h });
  try {
    const band = () => t.frame().split("\n").slice(2, 6).join("\n");
    await t.press("1");
    // A reader arrives at a screen that has finished drawing itself.
    await t.settle();
    // Down to the bottom, so there is somewhere above to scroll back to.
    for (let i = 0; i < 3; i++) await t.press(c.keys.next);
    for (let i = 0; i < 30; i++) await t.press("j");
    await t.settle();
    const standing = band();
    // The wheel moves this box, so an effect that scrolled on every render
    // would take the reader back to the selection on the next tick.
    for (let i = 0; i < 6; i++) await t.wheel(40, 10, "up");
    const wheeled = band();
    expect(wheeled).not.toBe(standing);
    await t.update({ ...s, time: s.time + 1000 });
    await t.settle();
    expect(band()).toBe(wheeled);
  } finally {
    await t.close();
  }
});

test("an open card writes what its room holds, and every action line shows", async () => {
  const c = defaults();
  // A machine whose agents were all started outside the agent slice: the card
  // has a conclusion and a trail for each of two scopes and a lane list that
  // grows with every one of them, which is more than a short screen holds.
  const s = escapedSnapshot({ lanes: 5, perLane: 2 });
  // The rows a card writes into are the rows its screen has left, so a wide
  // screen with short chrome above the list writes more than a narrow one.
  const seen: Record<string, string[]> = {};
  for (const size of [
    { width: 80, height: 31 },
    { width: 160, height: 36 },
  ]) {
    const t = await mount(s, c, size);
    try {
      await t.settle();
      const rows = t.frame().split("\n");
      const card = rows.findIndex((row) => row.includes("▾"));
      const next = rows.findIndex((row) => row.includes("Next "));
      const copied = rows.findIndex((row) =>
        row.includes("systemd-run --user --slice=agents.slice"),
      );
      const hint = rows.findIndex((row) => row.includes("opens Agents"));
      const footer = rows.findIndex((row) => row.includes("Tab region"));
      // Every line the reader acts on is on the screen, in order, above the
      // footer: what a description may take is what those lines leave.
      expect(card).toBeGreaterThan(0);
      expect(next).toBeGreaterThan(card);
      expect(copied).toBeGreaterThan(next);
      expect(hint).toBe(copied + 2);
      expect(footer).toBeGreaterThan(hint);
      // A wide screen draws a second column beside the card, so every row is
      // read only as far as the panel the card sits in.
      const panel = screenPad + panelWidth(screenWidth(size.width));
      const words = (row: string) =>
        row.slice(0, panel).replace("│", "").trim();
      expect(words(present(rows[copied + 1], "the row above the keys"))).toBe(
        "",
      );
      const drawn = rows.slice(card + 1, next).map(words);
      // The last row of the description is the blank above the action lines:
      // the rule of the block runs down it and no word does.
      expect(drawn[drawn.length - 1]).toBe("");
      // Nothing the card writes is cut, at either size.
      expect(drawn.join(" ")).not.toContain("…");
      seen[`${size.width}x${size.height}`] = drawn;
    } finally {
      await t.close();
    }
  }
  // The tall screen holds every paragraph the card's data has: a conclusion
  // and its trail for each scope, then the sentence naming the lanes, each
  // its own paragraph with a blank row between them.
  const tallRows = present(seen["160x36"], "the tall screen's card");
  const shortRows = present(seen["80x31"], "the short screen's card");
  const tall = tallRows.join(" ").replace(/\s+/g, " ");
  expect(tall.split("Launched bare")).toHaveLength(3);
  expect(tall).toContain("tmux-spawn-0.scope. Started from PID 1000");
  expect(tall).toContain("tmux-spawn-1.scope. Started from PID 1002");
  expect(tall).toContain("10 workers in 5 scopes: repo PID 1000");
  expect(tallRows.filter((row) => row === "")).toHaveLength(3);
  // The short screen spends twelve of its rows on the verdict, the tiles and
  // the headings above the list, so the card gives ground the way it is
  // written to: the trails and conclusions become their summary.
  const short = shortRows.join(" ").replace(/\s+/g, " ");
  expect(short).not.toContain("Started from PID");
  expect(short).not.toContain("Launched bare");
  expect(short).toContain("2 groups of processes: 2 bare.");
  expect(short).toContain("10 workers in 5 scopes: repo PID 1000");
  expect(shortRows.length).toBeLessThan(tallRows.length);
});

test("an open card breaks its detail into paragraphs, one per idea", async () => {
  const c = defaults();
  // A card whose detail is two ideas: what the memory limit does, and the lane
  // it is set on. Each holds one row at either size, so the row between them
  // is the break rather than a wrapped sentence.
  const s = emptySnapshot();
  s.lanes = [laneSnapshot({ dangerous: true })];
  for (const size of [
    { width: 80, height: 32 },
    { width: 160, height: 36 },
  ]) {
    const t = await mount(s, c, size);
    try {
      await t.settle();
      const rows = t.frame().split("\n");
      const card = rows.findIndex((row) => row.includes("▾"));
      const next = rows.findIndex((row) => row.includes("Next "));
      expect(card).toBeGreaterThan(0);
      // A wide screen draws a second column beside the card, so every row is
      // read only as far as the panel the card sits in.
      const panel = screenPad + panelWidth(screenWidth(size.width));
      const words = (row: string) =>
        row.slice(0, panel).replace("│", "").trim();
      const drawn = rows.slice(card + 1, next).map(words);
      // Idea, break, idea, break: the rule of the block runs down every row of
      // it, so a row of the detail carrying no word is a break.
      expect(drawn.map((row) => row === "")).toEqual([
        false,
        true,
        false,
        true,
      ]);
      expect(drawn[0]).toBe("The limit can stop work before it finishes.");
      expect(drawn[2]).toBe("Worker: lane-a PID 40.");
      // The breaks are rows of the same budget, so a card that spends two of
      // them is still inside it.
      expect(next - card - 1).toBeLessThanOrEqual(6);
    } finally {
      await t.close();
    }
  }
});

test("a screen too short for every fact counts what the card gave up", async () => {
  const c = defaults();
  const s = escapedSnapshot({ lanes: 5, perLane: 2 });
  const open = async (size: { width: number; height: number }) => {
    const t = await mount(s, c, size);
    try {
      await t.settle();
      const rows = t.frame().split("\n");
      const card = rows.findIndex((row) => row.includes("▾"));
      const next = rows.findIndex((row) => row.includes("Next "));
      const copied = rows.findIndex((row) =>
        row.includes("systemd-run --user --slice=agents.slice"),
      );
      const footer = rows.findIndex((row) => row.includes("Tab region"));
      const panel = screenPad + panelWidth(screenWidth(size.width));
      return {
        next,
        copied,
        footer,
        detail: rows
          .slice(card + 1, next)
          .map((row) => row.slice(0, panel).replace("│", "").trim())
          .join(" ")
          .replace(/\s+/g, " ")
          .trim(),
      };
    } finally {
      await t.close();
    }
  };
  // Short enough that the card cannot write both conclusions: it keeps the
  // first whole and counts the group it gave up, and the reader still has the
  // step to take and the command under it.
  const short = await open({ width: 160, height: 26 });
  expect(short.detail.split("Launched bare")).toHaveLength(2);
  expect(short.detail).toContain(
    "And 1 more group of processes not written here.",
  );
  expect(short.detail).not.toContain("…");
  expect(short.copied).toBeGreaterThan(short.next);
  expect(short.footer).toBeGreaterThan(short.copied);
  // Shorter still, below what any way of writing the description takes: the
  // floor holds, so the card counts every conclusion and names the lanes
  // rather than saying nothing, and the two lines to act on stay on screen.
  const tiny = await open({ width: 160, height: 23 });
  expect(tiny.detail).toBe(
    "2 groups of processes: 2 bare. 10 workers in 5 scopes: repo PID 1000, " +
      "repo PID 1001, repo PID 1002, repo PID 1003, repo PID 1004, repo PID 1005, " +
      "repo PID 1006 and 3 more.",
  );
  expect(tiny.copied).toBeGreaterThan(tiny.next);
  expect(tiny.footer).toBeGreaterThan(tiny.copied);
});

test("a card draws the rows it was measured for, at every width", async () => {
  const c = defaults();
  const s = escapedSnapshot({ lanes: 5, perLane: 2 });
  // A backlog whose line wraps to two rows at 64 columns.
  s.leftovers = {
    state: "read",
    time: s.time,
    testWorlds: null,
    failedUnits: 244,
    testProcesses: 7,
  };
  // Widths across the range a panel can be, at heights the room reaches, and
  // the heights that lost the key line while the action lines were measured
  // without the words drawn in front of them. Then at 64 columns, where the
  // leftovers line wraps, the heights whose card fills the room it has.
  const sizes = [
    ...[64, 76, 88, 100, 120, 130].flatMap((width) =>
      [35, 60].map((height) => ({ width, height })),
    ),
    ...[31, 32, 33, 34, 35].map((height) => ({ width: 100, height })),
  ];
  const filled = [37, 38, 39, 40, 41, 43].map((height) => ({
    width: 64,
    height,
  }));
  for (const size of [...sizes, ...filled]) {
    const t = await mount(s, c, size);
    try {
      await t.ui.renderOnce();
      await t.settle();
      const rows = t.frame().split("\n");
      const card = rows.findIndex((row) => row.includes("▾"));
      const next = rows.findIndex((row) => row.includes("Next "));
      const copied = rows.findIndex((row) =>
        row.includes("systemd-run --user --slice=agents.slice"),
      );
      const hint = rows.findIndex((row) => row.includes("opens Agents"));
      const at = `${size.width}x${size.height}`;
      // The line naming the keys is the last of the card and the first to fall
      // off the screen when a row is spent that nothing counted.
      expect(`${at}: ${hint > copied && copied > next && next > card}`).toBe(
        `${at}: true`,
      );
      const panel = screenPad + panelWidth(screenWidth(size.width));
      const words = (row: string | undefined) =>
        (row ?? "").slice(0, panel).replace("│", "").trim();
      // Above its floor, the card leaves blank the row the scroll box keeps
      // under the key line: one measured for a row the screen spent above it,
      // such as a wrapped leftovers line, writes into it.
      if (filled.includes(size))
        expect(`${at}: ${JSON.stringify(words(rows[hint + 1]))}`).toBe(
          `${at}: ""`,
        );
      const drawn = rows.slice(card + 1, next).map(words);
      // One blank row per paragraph: the break above each one after the first,
      // and the row above the action lines. A row the renderer added for
      // itself would stand here as a blank nothing was charged for.
      const blanks = drawn.filter((row) => row === "").length;
      const paragraphs = drawn.filter(
        (row, i) => row !== "" && (i === 0 || drawn[i - 1] === ""),
      ).length;
      expect(`${at}: ${blanks} blanks, ${paragraphs} paragraphs`).toBe(
        `${at}: ${paragraphs} blanks, ${paragraphs} paragraphs`,
      );
    } finally {
      await t.close();
    }
  }
});

test("an open card on a narrow terminal draws every row whole or cut with its mark", async () => {
  const c = defaults();
  const s = escapedSnapshot({ lanes: 2, perLane: 1 });
  // Terminals narrower than the 28 columns a card of 20 needs. The columns
  // the card has are written out: the two of the screen's padding on each
  // side, then the rule of the block and the indent after it, four in all.
  for (const { width, room } of [
    { width: 24, room: 16 },
    { width: 20, room: 12 },
  ]) {
    // Tall enough that the card writes its whole description, so the copy it
    // draws is the copy it holds.
    const t = await mount(s, c, { width, height: 120 });
    try {
      await t.settle();
      const rows = t.frame().split("\n");
      const panel = screenPad + panelWidth(screenWidth(width));
      const words = (row: string) =>
        row.slice(0, panel).replace("│", "").trim();
      const title = rows.findIndex((row) => row.includes("▾"));
      const keys = rows.findIndex((row) =>
        row.includes(`${keyLabel(c.keys.open)} opens`),
      );
      const copied = rows.findIndex((row) => row.includes("Copy "));
      expect(title).toBeGreaterThan(0);
      expect(copied).toBeGreaterThan(title);
      expect(keys).toBeGreaterThan(copied);
      const item = present(attention(s, c, { width: room })[0], "the card");
      if (item.command === undefined) throw new Error("no command to copy");
      // A row the edge shortens loses characters with nothing to say so; a
      // wrapped row loses none. Every character the card holds, in order, is
      // every character it draws.
      const bare = (text: string) => text.replace(/\s+/g, "");
      const held = [
        ...cardDetail(item, room, 1000),
        `Next ${item.next}`,
        `Copy ${item.command}`,
      ];
      const drawn = rows.slice(title + 1, keys).map(words);
      expect(bare(drawn.join(""))).toBe(bare(held.join("")));
      // The command, above all, comes back whole.
      expect(bare(drawn.slice(copied - title - 1).join(""))).toBe(
        bare(`Copy ${item.command}`),
      );
      // The two rows that are cut rather than wrapped end in the mark, and
      // what they keep is how the line they cut begins.
      const keyLine = `${keyLabel(c.keys.open)} opens Agents · ${keyLabel(c.keys.copy)} copies the command`;
      const titleRow = present(rows[title], "card title row");
      for (const [row, whole] of [
        [
          titleRow.slice(titleRow.indexOf("Error ") + 6, panel).trim(),
          item.title,
        ],
        [words(present(rows[keys], "key line")), keyLine],
      ] as const) {
        expect(row.endsWith("…")).toBe(true);
        expect(whole.startsWith(row.slice(0, -1))).toBe(true);
      }
    } finally {
      await t.close();
    }
  }
});

test("an open card draws the rows it measured, whatever its lane names hold", async () => {
  const c = defaults();
  // Lane names reach a card from a worktree basename and a window title: a
  // CJK basename draws two cells a character, and a title can carry a control
  // byte that draws as a blank. The plain names keep `agents.slice` in the
  // verdict, which a renderer wrapping on its own breaks after the stop.
  const named = (names: string[]) => {
    const s = escapedSnapshot({ lanes: 2, perLane: 1 });
    names.forEach((name, i) => {
      present(s.lanes[i], `lane ${i}`).name = name;
    });
    return s;
  };
  const machines = {
    plain: named(["kendex agent-0", "kendex agent-1"]),
    cjk: named(["智能体工作区智能体", "开发环境"]),
    control: named(["agent\u0007work", "agent\u001bwork"]),
  };
  for (const [kind, s] of Object.entries(machines))
    for (const width of [20, 24, 40, 100]) {
      // Tall enough that the card writes its whole description, so the rows
      // it holds are the rows it measured.
      const t = await mount(s, c, { width, height: 160 });
      try {
        await t.ui.renderOnce();
        // The last cell of a row is the scroll bar's; a wide character is one
        // character of the frame's text across its two cells.
        const rows = t
          .frame()
          .split("\n")
          .map((row) => row.slice(0, -1).replace("│", "").trim());
        const at = `${kind} at ${width}`;
        const title = rows.findIndex((row) => row.includes("▾"));
        const next = rows.findIndex((row) => row.startsWith("Next "));
        expect(`${at}: ${title > 0 && next > title}`).toBe(`${at}: true`);
        const room = detailWidth(width);
        const item = present(attention(s, c, { width: room })[0], `${at} card`);
        const measured = cardDetail(item, room, 1000).flatMap((part, i) => [
          ...(i > 0 ? [""] : []),
          ...wrapLines(part, room),
        ]);
        expect({ at, rows: rows.slice(title + 1, next) }).toEqual({
          at,
          rows: [...measured, ""],
        });
        for (const row of rows.slice(title + 1, next))
          expect({ at, row, fits: Bun.stringWidth(row) <= room }).toEqual({
            at,
            row,
            fits: true,
          });
        // No row of the screen ends a unit name the next row finishes.
        rows.forEach((row, i) => {
          expect({
            at,
            split: row.endsWith("agents.") && rows[i + 1]?.startsWith("slice"),
          }).toEqual({ at, split: false });
        });
      } finally {
        await t.close();
      }
    }
});

test("every kind of Home row is kept in view, and opened and chosen alike by the key and the mouse", async () => {
  const c = { ...defaults(), pressureHoldSeconds: 0 };
  /** A history holding one sample that carries all three Home row kinds. */
  const fresh = () => {
    const h = new History(c);
    h.add(emptySnapshot(1000));
    const s = everyCauseSnapshot(c);
    s.time = 2000;
    h.add(s);
    return { h, s };
  };
  const seed = fresh();
  const rows = homeItems(
    attention(seed.s, c),
    seed.s,
    5,
    seed.h.recentEvents(seed.s.time, recentChanges),
  );
  // Every kind the screen draws is in the fixture. The set is the type's own:
  // a kind added to `HomeItem` and missing here fails to compile, so this
  // test cannot quietly narrow when the fixture changes.
  const kinds: Record<HomeItem["kind"], true> = {
    concern: true,
    change: true,
    agent: true,
  };
  for (const kind of Object.keys(kinds))
    expect({ kind, drawn: rows.some((row) => row.kind === kind) }).toEqual({
      kind,
      drawn: true,
    });
  /** The words a row draws that tell it from the rows around it. */
  const words = (row: HomeItem) => {
    switch (row.kind) {
      case "concern":
        return row.item.title.slice(0, 16);
      case "change":
        return row.event.subject;
      case "agent":
        return row.lane.name;
      default: {
        const unknown: never = row;
        throw new Error(`Unknown Home row: ${String(unknown)}`);
      }
    }
  };
  // Every row of every list, walked on a terminal too short to hold them: the
  // row the reader reaches is the row marked, on the screen. The last agent
  // starts below the fold, asserted rather than assumed, so the walk reaches
  // rows that only the scroll can bring into view.
  const short = fresh();
  const t = await mount(
    short.s,
    c,
    { width: 100, height: 24 },
    { history: short.h },
  );
  try {
    await t.press("1");
    // A reader arrives at a screen that has finished drawing itself.
    await t.settle();
    const last = rows.findLast((row) => row.kind === "agent");
    expect(last && t.frame().includes(words(last))).toBe(false);
    const walked = new Set<string>();
    for (const [region, kind] of Object.keys(kinds).entries()) {
      await t.press(
        c.keys[present(homeRegions[region + 1], `${kind} region`).action],
      );
      for (const row of rows.filter((row) => row.kind === kind)) {
        await t.settle();
        expect({ kind, on: selectedRow(t.frame()) }).toEqual({
          kind,
          on: expect.stringContaining(words(row)) as unknown as string,
        });
        walked.add(kind);
        await t.press("down");
      }
    }
    expect([...walked]).toEqual(Object.keys(kinds));
  } finally {
    await t.close();
  }
  // The last row of each list, opened once by Enter and once by a click: the
  // two land on one screen.
  for (const [region, kind] of Object.keys(kinds).entries()) {
    const row = rows.findLast((row) => row.kind === kind);
    if (!row) throw new Error(`The fixture draws no ${kind} row`);
    const list = present(homeRegions[region + 1], `${kind} region`);
    const offset = rows.filter((other) => other.kind === kind).indexOf(row);
    const size = { width: 160, height: 60 };
    const keyed = fresh();
    const k = await mount(keyed.s, c, size, { history: keyed.h });
    let byKey: string[] = [];
    try {
      await k.press("1");
      await k.press(c.keys[list.action]);
      for (let i = 0; i < offset; i++) await k.press("down");
      await k.press("enter");
      byKey = underMarked(k.frame());
    } finally {
      await k.close();
    }
    const clicked = fresh();
    const m = await mount(clicked.s, c, size, { history: clicked.h });
    try {
      await m.press("1");
      // Found under its own list's heading: a lane's name is in the change
      // that says it started, too.
      const lines = m.frame().split("\n");
      const heading = lines.findIndex((line) => line.includes(list.title));
      const y = lines.findIndex(
        (line, at) => at > heading && line.includes(words(row)),
      );
      await m.click(present(lines[y], `${kind} row`).indexOf(words(row)), y);
      expect({ kind, opened: underMarked(m.frame()) }).toEqual({
        kind,
        opened: byKey,
      });
      // A click chooses the row it opens, as the keys that reach it do, so
      // coming back to Home lands on it.
      await m.press("1");
      expect({ kind, on: selectedRow(m.frame()) }).toEqual({
        kind,
        on: expect.stringContaining(words(row)) as unknown as string,
      });
    } finally {
      await m.close();
    }
  }
});
test.each(["complete", "incomplete", "unknown"] as const)(
  "Home counts agents as a fact only when every process was read: %s",
  async (processRead) => {
    const c = defaults();
    // The collector's sample when the process read misses its deadline: no
    // process, and only the agent lanes a watched slice names.
    const s = emptySnapshot();
    s.processRead = processRead;
    s.procs = [];
    s.lanes = [];
    if (processRead !== "complete")
      s.errors = [{ source: c.procRoot, message: "read missed its deadline" }];
    const t = await mount(s, c, { width: 120, height: 40 });
    try {
      await t.settle();
      const line = present(
        t
          .frame()
          .split("\n")
          .find((row) => row.includes(" cores · ")),
        "count line",
      );
      expect(line.includes(gap)).toBe(processRead !== "complete");
      expect(/\b0 agents\b/.test(line)).toBe(processRead === "complete");
    } finally {
      await t.close();
    }
  },
);

test("an open Home card separates the command from its step and copy hint", async () => {
  const c = defaults(),
    s = escapedSnapshot({ lanes: 1, perLane: 1 });
  const cards = attention(s, c);
  const at = cards.findIndex((card) => card.command !== undefined);
  const command = present(cards[at], "card with command").command;
  const t = await mount(s, c, { width: 180, height: 54 });
  try {
    for (let i = 0; i < at; i++) await t.press("down");
    await t.settle();
    const rows = t.frame().split("\n");
    const line = rows.findIndex((row) => row.includes(`Copy ${command}`));
    const hint = rows.findIndex(
      (row, i) => i > line && row.includes("copies the command"),
    );
    expect(line).toBeGreaterThan(0);
    expect(hint).toBeGreaterThan(line);
    expect(rows[line - 1]?.replace(/[ │]/g, "")).toBe("");
    expect(rows[hint - 1]?.replace(/[ │]/g, "")).toBe("");
  } finally {
    await t.close();
  }
});

test("Home wraps its single truthful verdict status, including unknown pressure", async () => {
  const c = { ...defaults(), pressureHoldSeconds: 0 };
  const missing = emptySnapshot();
  missing.system.pressure = {};
  const busy = emptySnapshot();
  busy.services = [
    serviceSnapshot({
      name: "busy\\x2dworker.service",
      path: "system.slice/busy\\x2dworker.service",
      cpuHourPercent: 40,
    }),
  ];
  const service = present(attention(busy, c)[0], "the busy service");
  expect(service.command).toBe(
    "journalctl -u 'busy\\x2dworker.service' --since '1 hour ago'",
  );
  expect(service.next).toEndWith(
    "sudo systemctl restart 'busy\\x2dworker.service'",
  );
  const slow = emptySnapshot();
  slow.system.load = [slow.system.cores, 0, 0];
  slow.system.pressure = { cpu: { some: 40, full: 0, total: 0 } };
  slow.lanes = [
    laneSnapshot({
      name: "long-agent-worktree-name-with-enough-words-to-wrap-the-verdict",
      cpu: 95,
    }),
  ];
  const waiting = emptySnapshot();
  waiting.system.load = [waiting.system.cores, 0, 0];
  waiting.system.pressure = { cpu: null, io: { some: 0, full: 0, total: 0 } };
  waiting.lanes = [laneSnapshot({ cwd: "/work/vgs-2935", pressure: 40 })];
  for (const [sample, expected] of [
    [missing, "Health unknown: no pressure data on this kernel"],
    [
      busy,
      "Warning: busy (worker) used 40% of a CPU core for an hour and may be stuck",
    ],
    [slow, "Warning: This computer is short of CPU, so all work runs slower"],
    [
      waiting,
      "Error: The worker on VGS-2935 runs slower: it waits for the CPU 40% of the time",
    ],
  ] as const) {
    const t = await mount(sample, c, { width: 80, height: 40 });
    try {
      await t.press("1");
      const lines = t.frame().split("\n");
      const start = lines.findIndex((row) =>
        row.includes(expected.split(":")[0] ?? ""),
      );
      expect(start).toBeGreaterThan(-1);
      const drawn = lines
        .slice(start, start + wrapLines(expected, screenWidth(80)).length)
        .map((row) => row.trim())
        .join(" ");
      expect(drawn).toBe(expected);
      expect(t.frame()).not.toMatch(
        /(?:Warning|Error): (?:Busy|Slow|Unknown|Unconfirmed):/,
      );
      if (sample === missing) expect(t.frame()).not.toContain("OK:");
    } finally {
      await t.close();
    }
  }
});

test.each([
  {
    name: "a fresh status reads each count, a backlog over the zeros",
    leftovers: {
      state: "read",
      time: 1000,
      testWorlds: 3,
      failedUnits: 0,
      testProcesses: 1,
    },
    lines: [
      "Test leftovers: 3 test worlds · 0 failed units · 1 old test process",
    ],
    plain: ["3 test worlds", "1 old test process"],
    dim: ["0 failed units"],
  },
  {
    // The warden writes these two null while no test-world pattern is set.
    name: "a count the warden could not take reads not available, never zero",
    leftovers: {
      state: "read",
      time: 1000,
      testWorlds: null,
      failedUnits: 244,
      testProcesses: null,
    },
    lines: [
      `Test leftovers: test worlds ${gap} · 244 failed units · old test processes ${gap}`,
    ],
    plain: ["244 failed units"],
    dim: [`test worlds ${gap}`, `old test processes ${gap}`],
  },
  {
    name: "no warden status leaves every count not available",
    leftovers: {
      state: "absent",
      time: null,
      testWorlds: null,
      failedUnits: null,
      testProcesses: null,
    },
    lines: [`Test leftovers: ${gap}: no agent warden status`],
    plain: [],
    dim: [gap],
  },
  {
    name: "a status the warden stopped writing says how old it is",
    leftovers: {
      state: "stale",
      time: 1000 - 300_000,
      testWorlds: null,
      failedUnits: null,
      testProcesses: null,
    },
    lines: [
      `Test leftovers: ${gap}: the agent warden last wrote its status 5m ago`,
    ],
    plain: [],
    dim: [gap],
  },
  {
    // Narrow, the line wraps between counts rather than cutting the last off.
    name: "a narrow terminal wraps the counts, keeping each whole",
    width: 64,
    leftovers: {
      state: "read",
      time: 1000,
      testWorlds: null,
      failedUnits: 244,
      testProcesses: 7,
    },
    lines: [
      `Test leftovers: test worlds ${gap} · 244 failed units`,
      "7 old test processes",
    ],
    plain: ["244 failed units", "7 old test processes"],
    dim: [`test worlds ${gap}`],
  },
  {
    name: "a narrow terminal wraps the reason, keeping the status's age",
    width: 64,
    leftovers: {
      state: "stale",
      time: 1000 - 300_000,
      testWorlds: null,
      failedUnits: null,
      testProcesses: null,
    },
    lines: [
      `Test leftovers: ${gap}: the agent warden last wrote`,
      "its status 5m ago",
    ],
    plain: [],
    dim: ["its status 5m ago"],
  },
  {
    name: "a stored sample from before the reading has none",
    leftovers: undefined,
    lines: [`Test leftovers: ${gap}`],
    plain: [],
    dim: [gap],
  },
] as const)("$name", async ({ leftovers, lines, plain, dim, ...row }) => {
  const s = emptySnapshot(1000);
  if (leftovers) s.leftovers = { ...leftovers };
  const t = await mount(s, defaults(), {
    width: ("width" in row ? row.width : undefined) ?? 140,
    height: 35,
  });
  try {
    await t.press("1");
    const drawn = t
      .frame()
      .split("\n")
      // The scroll bar takes the last column when the page overflows.
      .map((row) => row.replace(/[█▀▄]\s*$/, "").trim());
    const first = drawn.findIndex((row) => row.startsWith("Test leftovers:"));
    expect(drawn.slice(first, first + lines.length + 1)).toEqual([
      ...lines,
      "",
    ]);
    for (const text of plain)
      expect(cellStyle(t.ui, text, ui.dim)).toBe("plain");
    for (const text of dim) expect(cellStyle(t.ui, text, ui.dim)).toBe("dim");
  } finally {
    await t.close();
  }
});
