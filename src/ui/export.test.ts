import { expect, test } from "bun:test";
import { defaults } from "../config/config";
import { lanes } from "../model/lanes";
import { causeOrder } from "../model/verdict";
import {
  emptySnapshot,
  everyCauseSnapshot,
  groupSnapshot,
  laneSnapshot,
  processSnapshot,
  serviceSnapshot,
} from "../test/fixture";
import { present } from "../test/present";
import { attention } from "./attention";
import { exportSnapshot, summarySnapshot } from "./export";

// A lane name reaches a cell of the Agents table, which a Markdown renderer's
// table parser reads: an unescaped `|` would split the cell, a newline would
// end the row, and the rest would render as inline Markdown or HTML.
const cells: [name: string, cell: string][] = [
  ["a|b", "a\\|b"],
  ["a&b", "a&amp;b"],
  ["<b>", "\\<b\\>"],
  ["a\\b", "a\\\\b"],
  ["*a*_b_", "\\*a\\*\\_b\\_"],
  ["`a`", "\\`a\\`"],
  ["![x](y)", "\\!\\[x\\]\\(y\\)"],
  ["#1+{2}.", "\\#1\\+\\{2\\}\\."],
  ["a\nb\u001b[2J", "a b \\[2J"],
];

test.each(cells)("the Markdown report escapes the cell %p", (name, cell) => {
  const s = emptySnapshot();
  s.lanes = [laneSnapshot({ name })];
  const rows = exportSnapshot(s, "markdown").split("\n");
  const header = rows.findIndex((row) => row.startsWith("| Lane |"));
  expect(present(rows[header + 2], "the lane row")).toStartWith(`| ${cell} | `);
});

test("reports retain process threads and the exact memory cap", () => {
  const s = emptySnapshot();
  s.groups = [groupSnapshot({ max: 5242880 })];
  s.procs = [
    processSnapshot({
      pid: 4242,
      threads: 65,
      command: ["tool", "![payload](https://invalid)"],
    }),
  ];
  const report = exportSnapshot(s, "markdown");
  expect(
    report.split("\n").find((line) => line.startsWith("| agents")),
  ).toContain("| 5242880 |");
  expect(
    report.split("\n").find((line) => line.startsWith("| 4242 |")),
  ).toContain("| 65 |");
  expect(report).toContain("\\!\\[payload\\]");
  expect(report).not.toContain("![payload]");
});
test("the scratch table writes no age for a root it never read", () => {
  const s = emptySnapshot();
  s.storage.scratch = [
    {
      path: "/unread-root",
      bytes: null,
      age: null,
      modifiedAt: null,
      error: "ENOENT: no such file or directory",
      origin: "configured",
    },
  ];
  const report = exportSnapshot(s, "markdown");
  const row = report.split("\n").find((line) => line.includes("/unread-root"));
  expect(row).toContain("unavailable");
  expect(row).not.toMatch(/\|\s*0\s*\|/);
});
test("a lane with no member read exports its main process as unknown", () => {
  const s = emptySnapshot();
  s.lanes = [
    laneSnapshot({ id: "led.scope", name: "led", mainPid: 4071 }),
    laneSnapshot({ id: "bare.scope", name: "bare", mainPid: 0, pids: [] }),
  ];
  const stored = JSON.parse(exportSnapshot(s, "json")) as {
    lanes: { mainPid: number | null }[];
  };
  expect(stored.lanes.map((lane) => lane.mainPid)).toEqual([4071, null]);
  const rows = exportSnapshot(s, "markdown").split("\n");
  const pid = (name: string) =>
    rows.find((row) => row.startsWith(`| ${name} |`))?.split(" | ")[5];
  expect([pid("led"), pid("bare")]).toEqual(["4071", "?"]);
});
test("summary subjects never use navigation-only targets", () => {
  const c = defaults();
  const s = emptySnapshot();
  s.system.pressure.memory = { some: c.pressureRed + 1, full: 0, total: 0 };
  s.groups = [
    groupSnapshot({
      path: "app.slice",
      name: c.desktopSlice,
      swap: c.swapFloor + 1,
    }),
    groupSnapshot({
      path: "app.slice/shell.scope",
      name: "shell.scope",
      swap: c.swapFloor + 1,
    }),
  ];
  const summary = summarySnapshot(s, c);
  expect(
    summary.verdict.find((cause) => cause.cause === "system-memory"),
  ).toMatchObject({
    level: "warn",
    subject: null,
  });
  expect(
    summary.verdict.find((cause) => cause.cause === "desktop-swap"),
  ).toMatchObject({
    level: "danger",
    subject: "app.slice/shell.scope",
  });
});

test("summary meters keep unknown readings null and graded warn", () => {
  const c = defaults();
  const s = emptySnapshot();
  s.system.pressure = {};
  s.system.memory = {};
  // A running desktop slice whose swap could not be read.
  s.groups = [
    groupSnapshot({ path: c.desktopSlice, name: c.desktopSlice, swap: null }),
  ];
  const summary = summarySnapshot(s, c);
  expect(summary.meters).toContainEqual({
    id: "cpu",
    value: null,
    max: 100,
    level: "warn",
  });
  expect(summary.meters).toContainEqual({
    id: "memory",
    value: null,
    max: null,
    level: "warn",
  });
  expect(summary.meters).toContainEqual({
    id: "disk",
    value: null,
    max: 100,
    level: "warn",
  });
});

test("summary keeps service-cpu unmeasured until a unit has an hour average", () => {
  const c = defaults();
  const s = emptySnapshot();
  s.services = [serviceSnapshot({ cpuHourPercent: null })];
  expect(summarySnapshot(s, c).verdict).toContainEqual({
    cause: "service-cpu",
    level: null,
    subject: null,
  });
  // A failed unit listing is unmeasured too.
  s.services = null;
  expect(summarySnapshot(s, c).verdict).toContainEqual({
    cause: "service-cpu",
    level: null,
    subject: null,
  });
  s.services = [serviceSnapshot({ cpuHourPercent: 0 })];
  expect(
    summarySnapshot(s, c).verdict.some((v) => v.cause === "service-cpu"),
  ).toBe(false);
});

test("each raised cause carries its card's title and the processes it names", () => {
  const c = defaults();
  // The every-cause snapshot fires every host pressure, so a host card owns
  // each stalling lane there; a quiet host with stalling lanes raises the one
  // cause it cannot.
  const quiet = emptySnapshot();
  quiet.system.pressure = {
    cpu: { some: 1, full: 0, total: 0 },
    memory: { some: 0, full: 0, total: 0 },
    io: { some: 1, full: 0, total: 0 },
  };
  // The second lane leads no process, so the summary lists none for it.
  quiet.lanes = [
    laneSnapshot({ ioPressure: c.pressureRed + 1 }),
    laneSnapshot({
      id: "agents.slice/b.scope",
      name: "lane-b",
      mainPid: 0,
      ioPressure: c.pressureRed + 1,
    }),
  ];
  // Only the flyout titles that omit workers need a second line.
  const lanePids: Record<string, string[]> = {
    disk: ["writer"],
    "system-cpu": ["escaped"],
  };
  const seen = new Set<string>();
  for (const s of [everyCauseSnapshot(c), quiet]) {
    for (const lane of s.lanes) {
      lane.name = `.6claude claude ${lane.name}`;
      lane.branch = "vgs-2935";
    }
    const cards = attention(s, c);
    for (const entry of summarySnapshot(s, c).verdict) {
      seen.add(entry.cause);
      if (entry.cause === "unconfirmed-tool") {
        expect(entry).toEqual({
          cause: "unconfirmed-tool",
          level: null,
          subject: null,
        });
        continue;
      }
      if (entry.level === null)
        throw new Error(`Missing level for ${entry.cause}`);
      const card = present(
        cards.find((item) => item.id === entry.cause),
        `the ${entry.cause} card`,
      );
      expect(entry.title).toBe(card.title);
      expect(entry.title).not.toMatch(/claude|\.scope|\.slice|PID \d/);
      if (["unconfined", "memory-cap", "stalls"].includes(entry.cause))
        expect(entry.title).toContain("VGS-2935");
      expect(entry.open).toEqual([]);
      expect(entry.processes).toEqual(
        (lanePids[entry.cause] ?? []).map((name) => ({
          pid: 40,
          name: `.6claude claude ${name}`,
        })),
      );
    }
  }
  expect([...seen].sort()).toEqual(Object.keys(causeOrder).sort());
});

test.each([
  ["cpu", { pressure: 34.6 }, "the CPU", 34.6, 0, 35],
  ["memory", { memoryPressure: 100 }, "memory", 100, 99.99, 100],
  ["io", { ioPressure: 34.6 }, "the disk", 34.6, null, 35],
  ["memory", { memoryPressure: 100 }, "memory", 100, 100, 100],
] as const)(
  "the flyout and Home name the worker waiting for %s (%o, full %s)",
  (kind, reading, resource, some, full, rounded) => {
    const c = defaults();
    const s = emptySnapshot();
    s.system.load = [s.system.cores, 0, 0];
    s.system.pressure.cpu = { some: 15, full: 0, total: 0 };
    const lane = laneSnapshot({
      name: ".6claude claude vgs-2935",
      cwd: "/work/vgs-2935",
      ...reading,
    });
    s.lanes = [lane];
    s.groups = [
      groupSnapshot({
        path: lane.cgroup,
        pressure: {
          [kind]: { some, full, total: 0 },
        },
      }),
    ];
    const title =
      full === 100
        ? "The worker on VGS-2935 is stopped: it waits for memory"
        : `The worker on VGS-2935 runs slower: it waits for ${resource} ${rounded}% of the time`;
    expect(summarySnapshot(s, c).verdict).toContainEqual({
      cause: "stalls",
      subject: lane.id,
      title,
      processes: [],
      open: [],
      level: "danger",
    });
    const card = present(
      attention(s, c).find((item) => item.id === "stalls"),
      "waiting worker",
    );
    expect(card.title).toBe(title);
    expect(card.ways[0]).toEqual([
      `VGS-2935 PID 40 waited for ${resource} ${rounded}% of the time over the last 10 seconds.`,
    ]);
    expect(card.next).toBe(
      `Open Agents and check what else is using ${resource}.`,
    );
  },
);

test("a memory-high summary title names no group and lists each lane's main process", () => {
  const c = defaults();
  const s = emptySnapshot();
  // The bar widget's reader (VGS-2321) draws the summary title whole, so it
  // names no group; `processes` is where a reader lists the lanes. The second
  // lane is reached only through the cause's groups: the first near group is
  // the cause's consumer.
  const lanes = [
    laneSnapshot({
      id: "agents.slice/agent-confine-2853033-5727.scope",
      name: "lane-a",
      mainPid: 2853033,
    }),
    laneSnapshot({
      id: "agents.slice/agent-confine-2853100-5730.scope",
      name: "lane-b",
      mainPid: 2853100,
    }),
  ];
  s.lanes = lanes;
  s.groups = [
    ...lanes.map((lane) =>
      groupSnapshot({
        path: lane.id,
        name: present(lane.id.split("/")[1], "the scope name"),
        memory: 100,
        high: 100,
      }),
    ),
    groupSnapshot({
      path: "system.slice/tmux.service",
      name: "tmux.service",
      memory: 100,
      high: 100,
    }),
  ];
  const entry = summarySnapshot(s, c).verdict.find(
    (item) => item.cause === "memory-high",
  );
  expect(entry).toMatchObject({
    title: "Programs are close to their memory limit, so work may slow down",
    processes: [
      { pid: 2853033, name: "lane-a" },
      { pid: 2853100, name: "lane-b" },
    ],
  });
});

test.each([
  [
    "stalls",
    { ioPressure: 34.6 },
    "runs slower: it waits for the disk 35% of the time",
  ],
  [
    "unconfined",
    { unconfined: true },
    "runs without its usual limits and can slow this computer",
  ],
  [
    "memory-cap",
    { dangerous: true, memoryMax: 4_000_000_000 },
    "may stop early: it may use only 4 GB of memory",
  ],
] as const)(
  "a long folder leaves the reason visible for %s",
  (cause, reading, reason) => {
    const c = {
      ...defaults(),
      units: "decimal" as const,
      memoryFloor: 8_000_000_000,
    };
    const s = emptySnapshot();
    const lane = laneSnapshot({
      cwd: "/work/feature-authentication-rewrite",
      ...reading,
    });
    s.lanes = [lane];
    const card = present(
      attention(s, c).find((item) => item.id === cause),
      "worker card",
    );
    expect(card.title).toStartWith("Worker feature-");
    expect(card.title).toEndWith(`… ${reason}`);
    expect(Bun.stringWidth(card.title)).toBeLessThanOrEqual(80);
    expect(summarySnapshot(s, c).verdict).toContainEqual({
      cause,
      subject: lane.id,
      level: "danger",
      title: card.title,
      processes: [],
      open: [],
    });
  },
);

test("the worst wait owns both the flyout title and its target", () => {
  const c = defaults();
  const s = emptySnapshot();
  const first = laneSnapshot({ cwd: "/work/vgs-2928", ioPressure: 15 });
  const worst = laneSnapshot({
    id: "agents.slice/b.scope",
    cwd: "/work/vgs-2935",
    ioPressure: 60,
  });
  s.lanes = [first, worst];
  expect(summarySnapshot(s, c).verdict).toContainEqual({
    cause: "stalls",
    subject: worst.id,
    level: "danger",
    title:
      "The workers on VGS-2935 and 1 more run slower: they wait for the disk",
    processes: [],
    open: [],
  });
});

test("a short folder cannot send control bytes into the flyout", () => {
  const s = emptySnapshot();
  s.lanes = [
    laneSnapshot({ cwd: "/work/repo\nnext\u001bname", ioPressure: 35 }),
  ];
  expect(summarySnapshot(s, defaults()).verdict).toContainEqual({
    cause: "stalls",
    level: "danger",
    subject: "agents.slice/a.scope",
    title:
      "The worker in repo next name runs slower: it waits for the disk 35% of the time",
    processes: [],
    open: [],
  });
});

test("mixed waits name the longest resource and keep the whole item", () => {
  const c = defaults();
  const s = emptySnapshot();
  s.system.load = [s.system.cores, 0, 0];
  s.system.pressure.cpu = { some: 20, full: 0, total: 0 };
  s.lanes = [
    laneSnapshot({ id: "a", cwd: "/work/vgs-2928", pressure: 20 }),
    laneSnapshot({ id: "b", cwd: "/work/vgs-2935", ioPressure: 40 }),
    laneSnapshot({ id: "c", cwd: "/work/vgs-2940", memoryPressure: 30 }),
  ];
  expect(summarySnapshot(s, c).verdict).toContainEqual({
    cause: "stalls",
    subject: "b",
    level: "danger",
    title:
      "The workers on VGS-2935 and 2 more run slower: the longest wait is for the disk",
    processes: [],
    open: [],
  });
  const card = present(
    attention(s, c).find((item) => item.id === "stalls"),
    "mixed waits",
  );
  expect(card.ways[0]).toEqual([
    "VGS-2935 PID 40 waited for the disk 40% of the time over the last 10 seconds.",
    "VGS-2940 PID 40 waited for memory 30% of the time over the last 10 seconds.",
    "VGS-2928 PID 40 waited for the CPU 20% of the time over the last 10 seconds.",
  ]);
});

test("a shared launcher scope names its sole worker for waits, caps and escapes", () => {
  const c = {
    ...defaults(),
    units: "decimal" as const,
    memoryFloor: 8_000_000_000,
  };
  const s = emptySnapshot();
  const path = "app.slice/tmux-spawn-4.scope";
  const group = `/${path}`;
  const launcher = processSnapshot({
    pid: 10,
    ppid: 1,
    start: 1,
    age: 90,
    tool: null,
    comm: "bash",
    command: ["bash"],
    group,
    cwd: "/work/vgs-2928",
    branch: "vgs-2928",
  });
  const young = processSnapshot({
    pid: 11,
    ppid: 10,
    start: 86,
    age: 5,
    tool: "claude",
    group,
    cwd: "/work/vgs-2928",
    branch: "vgs-2928",
  });
  const agent = processSnapshot({
    pid: 12,
    ppid: 10,
    start: 71,
    age: 20,
    tool: "codex",
    group,
    comm: "codex",
    command: ["codex"],
    cwd: "/work/vgs-2935",
    branch: "vgs-2935",
  });
  s.groups = [
    groupSnapshot({
      path,
      name: "tmux-spawn-4.scope",
      pids: [10, 12],
      max: 4_000_000_000,
      writeRate: 200_000_000,
      pressure: { io: { some: 35, full: 0, total: 0 } },
    }),
  ];
  const scope = present(s.groups[0], "the launcher scope");
  for (const [members, item, pid] of [
    [[launcher, agent], "VGS-2935", 12],
    [[launcher, young, agent], "VGS-2928", 10],
  ] as const) {
    s.procs = [...members];
    scope.pids = members.map((proc) => proc.pid);
    s.lanes = lanes(s.groups, s.procs, c);
    expect(present(s.lanes[0], "the tmux scope").mainPid).toBe(launcher.pid);
    const cards = attention(s, c);
    const summary = summarySnapshot(s, c);
    const wait = `${item} PID ${pid} waited for the disk 35% of the time over the last 10 seconds.`;
    const stalls = present(
      cards.find((card) => card.id === "stalls"),
      "wait",
    );
    const cap = present(
      cards.find((card) => card.id === "memory-cap"),
      "cap",
    );
    expect(stalls.ways[0]).toEqual([wait]);
    expect(cap.keep).toBe(`Worker: ${item} PID ${pid}.`);
    for (const [cause, card, title] of [
      [
        "stalls",
        stalls,
        `The worker on ${item} runs slower: it waits for the disk 35% of the time`,
      ],
      [
        "memory-cap",
        cap,
        `The worker on ${item} may stop early: it may use only 4 GB of memory`,
      ],
    ] as const) {
      expect(card.title).toBe(title);
      expect(summary.verdict).toContainEqual({
        cause,
        subject: path,
        title,
        processes: [],
        open: [],
        level: "danger",
      });
    }
    s.system.pressure.io = { some: 70, full: 0, total: 0 };
    const disk = present(
      attention(s, c).find((card) => card.id === "disk"),
      "disk",
    );
    expect(disk.ways[0]).toContain(wait);
    expect(disk.next).toBe(
      `Reduce the number of build jobs for ${item} PID ${pid}.`,
    );
    s.system.pressure.io = { some: 0, full: 0, total: 0 };
  }
  for (const age of [5, 20]) {
    s.procs = [launcher, { ...young, age }, agent];
    s.lanes = lanes(s.groups, s.procs, c);
    const lane = present(s.lanes[0], "the tmux scope");
    expect(lane.mainPid).toBe(launcher.pid);
    const card = present(
      attention(s, c).find((item) => item.id === "unconfined"),
      "escape",
    );
    const title =
      age === 5
        ? "The worker on VGS-2935 runs without its usual limits and can slow this computer"
        : "The workers on VGS-2928 and 1 more run without their usual limits";
    expect(card.title).toBe(title);
    expect(card.target).toEqual({ kind: "lane", id: path });
    expect(card.keep).toContain("VGS-2935 PID 12");
    expect(card.command).toBe(
      age === 5
        ? "systemd-run --user --slice=agents.slice --scope -- codex"
        : undefined,
    );
    expect(summarySnapshot(s, c).verdict).toContainEqual({
      cause: "unconfined",
      subject: path,
      title,
      processes: [],
      open: [],
      level: "danger",
    });
  }
  // A retained lane from an older snapshot carries age and identity but no
  // process that can establish which command to copy.
  s.procs = [];
  const legacy = present(
    attention(s, c).find((item) => item.id === "unconfined"),
    "recorded escape",
  );
  expect(legacy.command).toBeUndefined();
  expect(legacy.target).toEqual({ kind: "lane", id: path });
});
