import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Collector } from "../collect/collector";
import { type PaneAddress, serverPart } from "../collect/tmux";
import { defaults } from "../config/config";
import {
  emptySnapshot,
  fixture,
  groupSnapshot,
  laneSnapshot,
  processSnapshot,
} from "../test/fixture";
import { present } from "../test/present";
import { laneBuilds } from "./builds";
import { exportedSnapshot } from "./export";
import {
  agentRows,
  effectiveMax,
  laneProjection,
  laneRowKey,
  lanes,
  ownPaneMark,
  parentChain,
  processTree,
  sliceCompared,
  standIn,
  standInLane,
} from "./lanes";
import type { Capability, Group, Lane, Proc, ProcessRead } from "./types";
import { buildLoad } from "./verdict";

/** What one tmux read gave, defaulting to a vsys that draws in no pane. */
const tmuxRead = (byId: Map<string, PaneAddress>, socket = "", own = "") => ({
  socket,
  own,
  byId,
});

test("managed rows with the same local address on different cores select independently", () => {
  const local = processSnapshot({
    pid: 40,
    ppid: 20,
    group: "/agents.slice/a.scope",
    tty: 7,
    pgrp: 20,
    tpgid: 20,
    env: {
      AGENT_RUNTIME_TERMINAL: "core-a/t1",
      CLAUDE_CONFIG_DIR: "/home/test/local",
    },
  });
  const remote = processSnapshot({
    pid: 50,
    ppid: 1,
    group: "/agents.slice/a.scope",
    env: {
      AGENT_RUNTIME_TERMINAL: "core-b/t1",
      CLAUDE_CONFIG_DIR: "/home/test/remote",
    },
  });
  for (const agents of [
    [local, remote],
    [remote, local],
  ]) {
    const pids = agents.map((agent) => agent.pid);
    const sample = laneProjection(
      [groupSnapshot({ pids })],
      agents,
      defaults(),
    );
    expect(sample.lanes.map((lane) => [lane.id, lane.pids])).toEqual([
      ["agents.slice/a.scope", pids],
    ]);
    expect(sample.lanes.map(laneRowKey)).toEqual(["hc:core-a/t1"]);
    expect(sample.lanes.map((lane) => lane.account)).toEqual(["local"]);
    const selected = agentRows(sample).map((lane) => ({
      key: laneRowKey(lane),
      pid: lane.mainPid,
      engine: lane.engine,
    }));
    expect(selected).toHaveLength(2);
    expect(selected).toContainEqual({
      key: "hc:core-a/t1",
      pid: local.pid,
      engine: { core: "core-a", address: "t1" },
    });
    expect(selected).toContainEqual({
      key: "hc:core-b/t1",
      pid: remote.pid,
      engine: { core: "core-b", address: "t1" },
    });
  }
});

test("Home names and opens one agent per scope and Agents keeps each Herdr terminal in either member order", () => {
  const tmux = "/tmp/tmux/test,999,0";
  const rootAccount = { CLAUDE_CONFIG_DIR: "/accounts/root" };
  const tmuxWorker = processSnapshot({
    env: {
      ...rootAccount,
      TMUX: tmux,
      TMUX_PANE: "%1",
      AGENT_RUNTIME_TERMINAL: "core-a/t1",
    },
  });
  const herdrWorker = processSnapshot({
    pid: 50,
    env: {
      CLAUDE_CONFIG_DIR: "/accounts/herdr",
      AGENT_RUNTIME_TERMINAL: "core-a/t2",
    },
  });
  const panes = tmuxRead(
    new Map([["%1", { address: "dev:0.1", window: "dev" }]]),
    serverPart(tmux),
  );
  const herdrRow = {
    key: "hc:core-a/t2",
    mainPid: herdrWorker.pid,
    account: "herdr",
    pane: "",
    address: "",
    window: "",
    engine: { core: "core-a", address: "t2" },
  };
  const physicalRow = {
    key: "agents.slice/a.scope",
    mainPid: tmuxWorker.pid,
    account: "root",
    pane: "",
    address: "",
    window: "",
    engine: undefined,
  };
  const launcher = processSnapshot({
    pid: tmuxWorker.pid,
    tool: null,
    comm: "bash",
    command: ["/bin/bash"],
    env: rootAccount,
  });
  const tmuxLauncher = { ...launcher, env: { TMUX: tmux, TMUX_PANE: "%1" } };
  // agent-confine retains the inherited Herdr claim inside a capped scope.
  const sharedRoot = processSnapshot({
    pid: 9000,
    env: {
      ...rootAccount,
      AGENT_RUNTIME_TERMINAL: "core-a/t2",
    },
  });
  const lowerPidClaimant = processSnapshot({
    ...herdrWorker,
    pid: 200,
    start: 200,
  });
  const rootTerminal = {
    ...herdrRow,
    mainPid: sharedRoot.pid,
    account: "root",
  };
  // A shell started in Herdr terminal t2, on its tty 7, holds the foreground
  // until an agent it runs takes it.
  const shellLauncher = processSnapshot({
    ...launcher,
    tty: 7,
    pgrp: launcher.pid,
    tpgid: launcher.pid,
    env: { ...rootAccount, AGENT_RUNTIME_TERMINAL: "core-a/t2" },
  });
  // Two agents inherit one claim. The older one is the agent Home would
  // name; the younger one has the lower PID, so each rank picks differently.
  const claimant = (pid: number, start: number, account: string) =>
    processSnapshot({
      pid,
      start,
      tty: 7,
      pgrp: pid,
      tpgid: launcher.pid,
      env: {
        CLAUDE_CONFIG_DIR: `/accounts/${account}`,
        AGENT_RUNTIME_TERMINAL: "core-a/t2",
      },
    });
  const older = claimant(300, 200, "older");
  const younger = claimant(250, 300, "younger");
  const foreground = (agent: Proc, tty = 7): Proc => ({
    ...agent,
    tty,
    tpgid: agent.pid,
  });
  const claimed = (agent: Proc, account: string) => ({
    ...herdrRow,
    mainPid: agent.pid,
    account,
  });
  type Row = typeof herdrRow | typeof physicalRow;
  const cases: {
    main: Proc;
    member: Proc;
    other?: Proc;
    /** `other` runs under `member` rather than beside it. */
    nested?: boolean;
    /** The scope holds no process itself; its members are in a child cgroup. */
    descendantOnly?: boolean;
    expected: Row[];
    home?: Row;
  }[] = [
    ...[
      tmuxWorker.env,
      { TMUX_PANE: "%1", AGENT_RUNTIME_TERMINAL: "core-a/t1" },
      { TMUX: tmux, AGENT_RUNTIME_TERMINAL: "core-a/t1" },
    ].map((env) => ({
      main: herdrWorker,
      member: { ...tmuxWorker, env },
      expected: [herdrRow],
    })),
    {
      main: tmuxWorker,
      member: herdrWorker,
      expected: [
        {
          ...physicalRow,
          pane: "%1",
          address: "dev:0.1",
          window: "dev",
        },
        herdrRow,
      ],
    },
    {
      main: { ...tmuxWorker, env: rootAccount },
      member: herdrWorker,
      expected: [physicalRow, herdrRow],
    },
    {
      main: launcher,
      member: herdrWorker,
      expected: [herdrRow],
    },
    // A tmux launcher keeps its pane row, and Home opens the Herdr child that
    // supplies its account, whether or not the child holds the foreground.
    ...[herdrWorker, foreground(herdrWorker)].map((child) => ({
      main: tmuxLauncher,
      member: child,
      expected: [
        {
          ...physicalRow,
          account: "herdr",
          pane: "%1",
          address: "dev:0.1",
          window: "dev",
        },
        herdrRow,
      ],
      home: herdrRow,
    })),
    {
      main: sharedRoot,
      member: lowerPidClaimant,
      expected: [rootTerminal],
    },
    // The claimant that holds the terminal's foreground wins, then the agent
    // Home would name, then the lowest PID; a zombie holds nothing.
    {
      main: shellLauncher,
      member: foreground(younger),
      other: older,
      expected: [claimed(younger, "younger")],
    },
    {
      main: shellLauncher,
      member: younger,
      other: foreground(older),
      expected: [claimed(older, "older")],
    },
    {
      main: shellLauncher,
      member: younger,
      other: older,
      expected: [claimed(older, "older")],
    },
    {
      main: shellLauncher,
      member: { ...foreground(younger), state: "Z" },
      other: older,
      expected: [claimed(older, "older")],
    },
    // A detached claimant holds no tty and says nothing about the terminal's,
    // even when it is the oldest carrier under a launcher whose claim is
    // unread.
    {
      main: { ...launcher, env: {}, envAvailable: false },
      member: foreground(younger),
      other: { ...older, tty: 0, tpgid: -1 },
      expected: [claimed(younger, "younger")],
    },
    // A nested agent holding the foreground of a PTY of its own cannot show
    // the claimed terminal, though its PID is lower.
    {
      main: { ...tmuxWorker, env: rootAccount },
      member: foreground(older),
      other: foreground(younger, 8),
      nested: true,
      expected: [physicalRow, claimed(older, "older")],
    },
    // With no member in the scope's own cgroup, the oldest agent leads it.
    {
      main: older,
      member: younger,
      descendantOnly: true,
      expected: [claimed(older, "older")],
    },
  ];
  for (const {
    main,
    member,
    other,
    nested,
    descendantOnly,
    expected,
    home = expected[0],
  } of cases) {
    const children = [
      { ...member, ppid: main.pid },
      ...(other ? [{ ...other, ppid: nested ? member.pid : main.pid }] : []),
    ];
    for (const members of [
      [...children, main],
      [main, ...children.toReversed()],
    ]) {
      const pids = members.map((member) => member.pid);
      const scope = groupSnapshot({
        pids: descendantOnly ? [] : pids,
        cpuPercent: 18,
      });
      const groups = descendantOnly
        ? [
            scope,
            groupSnapshot({
              path: `${scope.path}/payload`,
              parent: scope.path,
              name: "payload",
              pids,
            }),
          ]
        : [scope];
      const sample = laneProjection(groups, members, defaults(), 1, panes);
      const rows = agentRows(sample);
      expect(
        rows.map((row) => ({
          key: laneRowKey(row),
          mainPid: row.mainPid,
          account: row.account,
          pane: row.pane,
          address: row.address,
          window: row.window,
          engine: row.engine,
        })),
      ).toEqual(expected);
      const { key, account, engine } = present(home, "the row Home opens");
      expect(
        sample.lanes.map((row) => ({
          key: laneRowKey(row),
          mainPid: row.mainPid,
          account: row.account,
          engine: row.engine,
        })),
      ).toEqual([{ key, mainPid: main.pid, account, engine }]);
      for (const row of [...sample.lanes, ...rows]) {
        expect(row).toMatchObject({
          cgroup: scope.path,
          pids,
          cpu: 18,
          rss: members.reduce((rss, member) => rss + member.rss, 0),
        });
      }
    }
  }
});

test("terminal rows share scope accounting and keep empty lanes out of the compact export", () => {
  let reads = 0;
  const pids = Array.from({ length: 24 }, (_, index) => 40 + index);
  const agents = pids.map((pid) => {
    const agent = processSnapshot({
      pid,
      group: "/agents.slice/a.scope",
      env: { AGENT_RUNTIME_TERMINAL: `core-${pid}/t1` },
    });
    return Object.defineProperty(agent, "rss", {
      get: () => {
        reads++;
        return 4096;
      },
    });
  });
  const projection = laneProjection(
    [
      groupSnapshot({ pids }),
      groupSnapshot({
        path: "agents.slice/empty.scope",
        name: "empty.scope",
        pids: [],
      }),
    ],
    agents,
    defaults(),
  );
  expect(reads).toBe(24);
  const rows = agentRows(projection);
  expect(rows.map((row) => row.mainPid)).toEqual([...pids, 0]);
  const physical = present(projection.lanes[0], "the accounting lane");
  expect(present(rows[1], "a second terminal in the same scope").pids).toBe(
    physical.pids,
  );
  expect(reads).toBe(24);

  const printed = exportedSnapshot({ ...emptySnapshot(), ...projection });
  expect(printed.lanes.map((lane) => lane.mainPid)).toEqual([40, null]);
  expect(printed.agentRows).toBeUndefined();
  expect(printed.terminalRows?.map((row) => row.mainPid)).toEqual(pids);
  for (const row of printed.terminalRows ?? []) {
    expect(Object.keys(row).sort()).toEqual([
      "engine",
      "id",
      "identity",
      "mainPid",
      "rowKey",
    ]);
    expect(row.id).toBe(physical.id);
  }
});

test("only an unconfirmed name with an absolute temporary path is a stand-in", () => {
  const c = { ...defaults(), scratchDirs: ["/home/x/dev/.scratch/agents/"] };
  const candidate = processSnapshot({
    tool: null,
    unconfirmedTool: "claude",
    unconfirmedPath: "/usr/local/bin/claude",
    cwd: "/home/x/dev/.worktrees/kendex/ken-4687",
    command: ["claude"],
  });
  const rows: [string, Partial<Proc>, boolean][] = [
    [
      "harness-bin script",
      { command: ["bash", "/tmp/run/harness-bin/claude"] },
      true,
    ],
    ["Rust fixture cwd", { cwd: "/home/x/dev/kendex/tmp/v/.tmpABCD" }, true],
    [
      "symlink argv",
      { command: ["/tmp/run/claude"], unconfirmedPath: "/usr/bin/sleep" },
      true,
    ],
    ["tested path", { unconfirmedPath: "/var/tmp/run/claude" }, true],
    ["cache tmp component", { cwd: "/home/x/.cache/agents/tmp/run" }, true],
    ["scratch root", { cwd: "/home/x/dev/.scratch/agents" }, true],
    [
      "scratch child",
      { command: ["bun", "/home/x/dev/.scratch/agents/run/claude"] },
      true,
    ],
    [
      "confirmed under tmp",
      { tool: "claude", unconfirmedTool: null, cwd: "/tmp/run" },
      false,
    ],
    ["stable install", { command: ["/home/x/.local/bin/claude"] }, false],
    [
      "bare argv",
      { command: ["claude"], cwd: null, unconfirmedPath: null },
      false,
    ],
    [
      "relative tmp",
      { command: ["tmp/claude"], cwd: null, unconfirmedPath: null },
      false,
    ],
    ["scratch sibling", { cwd: "/home/x/dev/.scratch/agents-old/run" }, false],
    ["tmp name prefix", { cwd: "/home/x/tmp-worktree" }, false],
    ["prompt argument", { command: ["/usr/bin/other", "/tmp/claude"] }, false],
  ];
  for (const [name, override, expected] of rows)
    expect(standIn({ ...candidate, ...override }, c), name).toBe(expected);
});

test("stand-in lanes use temporary identity and all owned members, never names", () => {
  const c = { ...defaults(), scratchDirs: ["/home/x/dev/.scratch/agents/"] };
  const rows: [string, Partial<Lane>, Partial<Proc>[], boolean][] = [
    [
      "script",
      {},
      [{ command: ["bash", "/tmp/run/harness-bin/claude"] }],
      true,
    ],
    [
      "sleep",
      { cwd: "/repo/tmp/v/.tmpABCD" },
      [{ command: ["/bin/sleep"] }],
      true,
    ],
    [
      "stub",
      { cwd: "/repo/tmp/v/wt.ABCD" },
      [{ command: ["/repo/tests/stub/claude"] }],
      true,
    ],
    [
      "tmux",
      {},
      [{ command: ["tmux", "new-session"], cwd: "/var/tmp/run" }],
      true,
    ],
    [
      "symlink argv",
      {},
      [{ command: ["/tmp/run/claude"], executable: "/usr/bin/sleep" }],
      true,
    ],
    ["tested path", {}, [{ unconfirmedPath: "/tmp/run/claude" }], true],
    [
      "scratch script",
      {},
      [{ command: ["sh", "/home/x/dev/.scratch/agents/wt.ABCD/stub"] }],
      true,
    ],
    ["scratch root", { cwd: "/home/x/dev/.scratch/agents" }, [], true],
    [
      "missing main",
      { pids: [40, 41] },
      [{ pid: 41, cwd: "/repo/tmp/v/.tmpABCD" }],
      true,
    ],
    [
      "empty temporary identity",
      { cwd: "/repo/tmp/v/.tmpABCD", mainPid: 0, pids: [] },
      [],
      true,
    ],
    ["confirmed lane", { tool: "claude", cwd: "/tmp/run" }, [], false],
    [
      "confirmed child",
      { cwd: "/tmp/run", pids: [40, 41] },
      [{}, { pid: 41, tool: "claude" }],
      false,
    ],
    [
      "other lane's confirmed process",
      { cwd: "/tmp/run" },
      [{ pid: 41, tool: "claude" }],
      true,
    ],
    [
      "other lane's temporary process",
      {},
      [{ pid: 41, cwd: "/tmp/run" }],
      false,
    ],
    [
      "worktree",
      { cwd: "/home/x/dev/.worktrees/kendex/ken-4687" },
      [{}],
      false,
    ],
    ["unread lane", { cwd: "", mainPid: 0, pids: [] }, [], false],
    ["name only", { name: ".tmpABCD tmux 9300" }, [], false],
    [
      "scratch sibling",
      { cwd: "/home/x/dev/.scratch/agents-old/run" },
      [],
      false,
    ],
    ["relative command", {}, [{ command: ["tmp/claude"] }], false],
    [
      "prompt argument",
      {},
      [{ command: ["/usr/bin/other", "/tmp/claude"] }],
      false,
    ],
  ];
  for (const [name, lane, procs, expected] of rows)
    expect(
      standInLane(
        laneSnapshot({ tool: "", ...lane }),
        procs.map((p) => processSnapshot({ tool: null, ...p })),
        c,
      ),
      name,
    ).toBe(expected);
});

test("process trees keep children under their own parent despite PID order", () => {
  const a = processSnapshot({ pid: 40, ppid: 1, start: 10 });
  const b = processSnapshot({ pid: 20, ppid: 1, start: 20 });
  const child = processSnapshot({ pid: 10, ppid: 40, start: 30 });
  const grandchild = processSnapshot({ pid: 30, ppid: 10, start: 40 });
  expect(
    processTree([child, b, grandchild, a]).map(({ proc, depth }) => [
      proc.pid,
      depth,
    ]),
  ).toEqual([
    [40, 0],
    [10, 1],
    [30, 2],
    [20, 0],
  ]);
  expect(parentChain(child, [child, { ...a, start: 50 }])).toEqual([]);
});

test("an ungrouped lane takes its main PID from the scope root, not enumeration order", () => {
  const c = defaults();
  const wrapper = processSnapshot({
    pid: 100,
    ppid: 1,
    start: 100,
    comm: "wrapper",
    cwd: "/repo/wrapper",
    group: "/user.slice/escaped",
  });
  const child = processSnapshot({
    pid: 50,
    ppid: 100,
    start: 200,
    comm: "claude",
    cwd: "/repo/child",
    group: "/user.slice/escaped",
  });
  const only = present(lanes([], [child, wrapper], c)[0], "the one lane");
  expect([only.mainPid, only.name]).toEqual([100, "claude wrapper"]);
});

test("a lane with no configured name falls back to the launched program", () => {
  const c = { ...defaults(), laneNameParts: [] };
  const proc = processSnapshot({
    comm: "MainThread",
    command: ["/opt/copilot/bin/copilot"],
    tool: "copilot",
    cwd: null,
    group: "/app.slice/escaped",
  });
  const lane = present(lanes([], [proc], c)[0], "the unnamed lane");
  expect(lane.name).toBe("copilot");
});

test("lane accounts follow the agent environment, retain unconfirmed identity and leave non-agents unnamed", () => {
  const c = defaults();
  const group = groupSnapshot({ pids: [40, 41] });
  const shell = processSnapshot({
    pid: 40,
    ppid: 1,
    start: 100,
    tool: null,
    comm: "bash",
    command: ["/bin/bash"],
    group: "/agents.slice/a.scope",
    env: {},
    envAvailable: true,
  });
  const agent = processSnapshot({
    pid: 41,
    ppid: 40,
    start: 200,
    tool: "copilot",
    comm: "copilot",
    group: shell.group,
    env: { COPILOT_HOME: "/home/u/.1copilot" },
    envAvailable: true,
  });
  const rows: [
    string,
    Partial<Proc>,
    Partial<Proc> | null,
    Group[],
    string | null,
    string,
  ][] = [
    [
      "child owns account",
      { env: { CLAUDE_CONFIG_DIR: "/home/u/.2claude" } },
      {},
      [group],
      ".1copilot",
      "copilot",
    ],
    ["escaped child", { envAvailable: false }, {}, [], ".1copilot", "copilot"],
    [
      "read child default",
      { env: { COPILOT_HOME: "/x/shell" } },
      { env: {} },
      [group],
      null,
      "copilot",
    ],
    [
      "unread child fallback",
      { env: { COPILOT_HOME: "/x/shell" } },
      { envAvailable: false },
      [group],
      "shell",
      "copilot",
    ],
    [
      "both unread",
      { envAvailable: false },
      { envAvailable: false },
      [group],
      null,
      "copilot",
    ],
    [
      "confirmed beats candidate",
      {
        unconfirmedTool: "claude",
        env: { CLAUDE_CONFIG_DIR: "/home/u/.2claude" },
      },
      {},
      [group],
      ".1copilot",
      "copilot",
    ],
    [
      "unconfirmed Claude",
      {
        unconfirmedTool: "claude",
        env: { CLAUDE_CONFIG_DIR: "/home/u/.2claude" },
      },
      null,
      [group],
      ".2claude",
      "",
    ],
    [
      "non-agent scope",
      { env: { CLAUDE_CONFIG_DIR: "/home/u/.2claude" } },
      null,
      [group],
      null,
      "",
    ],
  ];
  for (const [scenario, root, child, groups, account, tool] of rows) {
    const path = groups.length ? shell.group : "/session-1.scope";
    const members = [
      { ...shell, group: path, ...root },
      ...(child === null ? [] : [{ ...agent, group: path, ...child }]),
    ];
    const lane = present(lanes(groups, members, c)[0], scenario);
    expect(
      { main: lane.mainPid, account: lane.account, tool: lane.tool },
      scenario,
    ).toEqual({ main: 40, account, tool });
  }
});

test("two agents in one worktree under different accounts get different names", () => {
  const c = defaults();
  const groups = [
    groupSnapshot({ path: "agents.slice/a.scope", name: "a.scope", pids: [1] }),
    groupSnapshot({ path: "agents.slice/b.scope", name: "b.scope", pids: [2] }),
  ];
  const procs = [
    processSnapshot({
      pid: 1,
      cwd: "/repo/kendex",
      group: "/agents.slice/a.scope",
      env: { CLAUDE_CONFIG_DIR: "/home/x/.2claude", TMUX_PANE: "%3" },
    }),
    processSnapshot({
      pid: 2,
      comm: "codex",
      tool: "codex",
      cwd: "/repo/kendex",
      group: "/agents.slice/b.scope",
      env: { CODEX_HOME: "/home/x/.codex", VSYS_PANE_TITLE: "review" },
    }),
  ];
  const named = lanes(groups, procs, c);
  const a = present(named[0], "the first lane");
  const b = present(named[1], "the second lane");
  // The accounts already separate these two, so neither carries a pane.
  expect(a.name).toBe(".2claude claude kendex");
  expect(b.name).toBe(".codex codex review kendex");
  expect([a.account, a.pane, b.title]).toEqual([".2claude", "%3", "review"]);
});

test("a name carries no disambiguator, and what separates two is on the lane", () => {
  const c = defaults();
  const same = (n: number, pane: string, cwd = "/repo/kendex") =>
    processSnapshot({
      pid: n,
      cwd,
      group: `/agents.slice/${n}.scope`,
      env: { CLAUDE_CONFIG_DIR: "/home/x/.2claude", TMUX_PANE: pane },
    });
  const groups = [1, 2].map((n) =>
    groupSnapshot({
      path: `agents.slice/${n}.scope`,
      name: `${n}.scope`,
      pids: [n],
    }),
  );
  // Different worktrees: the directory separates them.
  const byDirectory = lanes(
    groups,
    [same(1, "%3", "/repo/one"), same(2, "%9", "/repo/two")],
    c,
  );
  expect(byDirectory.map((l) => l.name)).toEqual([
    ".2claude claude one",
    ".2claude claude two",
  ]);
  // One worktree and two panes: nothing about the two names differs, and
  // nothing is appended to make one. An id on some rows and not others reads
  // as arbitrary; the screens carry it in a column of its own instead.
  const same2 = lanes(groups, [same(1, "%17"), same(2, "%21")], c);
  expect(same2.map((l) => l.name)).toEqual([
    ".2claude claude kendex",
    ".2claude claude kendex",
  ]);
  for (const lane of same2) {
    expect(lane.name).not.toContain("PID");
    expect(lane.name).not.toContain("%");
  }
  // What tells them apart is on the lane for a column to draw: the process
  // that leads each one, and the pane handle it acts through.
  expect(same2.map((l) => l.mainPid)).toEqual([1, 2]);
  expect(same2.map((l) => l.pane)).toEqual(["%17", "%21"]);
});

test("a lane reports its cgroup, its charged resources and its effective caps", () => {
  const c = defaults();
  const groups = [
    groupSnapshot({
      path: "agents.slice",
      name: "agents.slice",
      max: 2147483648,
    }),
    groupSnapshot({
      path: "agents.slice/a.scope",
      name: "a.scope",
      pids: [1, 2, 3, 4, 5],
      cpuPercent: 200,
      cache: 4096,
      readRate: 1048576,
      writeRate: 2097152,
      weight: 50,
      max: null,
    }),
  ];
  const group = "/agents.slice/a.scope";
  const procs = [
    processSnapshot({
      pid: 1,
      group,
      env: { MAKEFLAGS: "-j6 --jobserver-auth=fifo:/tmp/f" },
    }),
    processSnapshot({ pid: 2, group, build: "rustc", tool: null, age: 90 }),
    processSnapshot({ pid: 3, group, build: "ld.mold", tool: null }),
    processSnapshot({ pid: 4, group, build: "test", tool: null }),
    processSnapshot({
      pid: 5,
      group,
      tool: null,
      comm: "sccache",
      command: ["/usr/bin/sccache", "rustc"],
    }),
  ];
  const lane = present(lanes(groups, procs, c, 4)[0], "the lane");
  expect(lane.cgroup).toBe("agents.slice/a.scope");
  expect([lane.cache, lane.readRate, lane.writeRate]).toEqual([
    4096, 1048576, 2097152,
  ]);
  expect([lane.cpu, lane.cpuShare]).toEqual([200, 50]);
  // The oldest member gives the age, and every member's resident memory sums.
  expect([lane.age, lane.rss]).toEqual([90, 5 * 1024]);
  expect(lane.builds).toEqual({ rustc: 1, "ld.mold": 1, test: 1 });
  expect([lane.linkers, lane.rustc, lane.tests, lane.sccache]).toEqual([
    1, 1, 1, 1,
  ]);
  expect([lane.memoryMax, lane.memoryMaxKnown, lane.cpuWeight]).toEqual([
    2147483648,
    true,
    50,
  ]);
  expect([lane.jobs, lane.jobserver]).toEqual([6, "fifo:/tmp/f"]);
});

test("counters the kernel did not report stay unknown rather than becoming zero", () => {
  const c = defaults();
  const groups = [
    groupSnapshot({
      path: "agents.slice/a.scope",
      name: "a.scope",
      pids: [1],
      cache: null,
      readRate: null,
      writeRate: null,
      cpuPercent: null,
      weight: null,
    }),
  ];
  const lane = present(
    lanes(
      groups,
      [
        processSnapshot({
          pid: 1,
          group: "/agents.slice/a.scope",
          cpuPercent: null,
        }),
      ],
      c,
      4,
    )[0],
    "the lane",
  );
  expect([
    lane.cache,
    lane.readRate,
    lane.writeRate,
    lane.cpuShare,
    lane.cpuWeight,
    lane.memoryMax,
  ]).toEqual([null, null, null, null, null, null]);
});

// A watched scope whose group CPU and swap are both unknown, with no member
// process read on this sample (it exited between the cgroup.procs read and
// the /proc read): the empty-member fallback must not read as "every member
// known", which `[].every(...)` answers true and sums to zero, and no member
// leaves no resident memory to sum and no start time to take an age from.
test("a scope with no readable member reads unknown CPU, swap, memory and age", () => {
  const c = defaults();
  const group = groupSnapshot({
    path: "agents.slice/gone.scope",
    name: "gone.scope",
    pids: [99],
    cpuPercent: null,
    swap: null,
  });
  const lane = present(lanes([group], [], c)[0], "the watched lane");
  expect([lane.cpu, lane.swap, lane.rss, lane.age]).toEqual([
    null,
    null,
    null,
    null,
  ]);
});

test("lane totals require a complete process walk, while group counters remain measured", () => {
  const c = defaults();
  const group = groupSnapshot({
    pids: [40, 41],
    cpuPercent: null,
    swap: null,
    tasks: null,
  });
  const a = processSnapshot({
    pid: 40,
    rss: 1024,
    cpuPercent: 10,
    swap: 20,
    threads: 2,
  });
  const b = processSnapshot({
    pid: 41,
    rss: 2048,
    cpuPercent: 15,
    swap: 30,
    threads: 3,
  });
  const rows: [string, Group[], Proc[], (number | null)[], ProcessRead?][] = [
    ["complete", [group], [a, b], [3072, 25, 50, 5]],
    // A complete walk that lacks a reported pid read it after that pid exited.
    ["a member exited before the walk", [group], [a], [1024, 10, 20, 2]],
    ["one unread member", [group], [a], [null, null, null, null], "incomplete"],
    ["all unread", [group], [], [null, null, null, null]],
    [
      "no reported member",
      [{ ...group, pids: [] }],
      [],
      [null, null, null, null],
    ],
    [
      "group counters",
      [{ ...group, cpuPercent: 0, swap: 0, tasks: 0 }],
      [a],
      [null, 0, 0, 0],
      "incomplete",
    ],
    [
      "unread child member",
      [
        { ...group, pids: [40] },
        groupSnapshot({
          path: `${group.path}/child`,
          name: "child",
          pids: [41],
        }),
      ],
      [a],
      [null, null, null, null],
      "incomplete",
    ],
    [
      "a member moved after the group read",
      [{ ...group, kernelPath: "/agents.slice/a.scope" }],
      [a, { ...b, group: "/app.slice/b.scope", tool: null }],
      [1024, 10, 20, 2],
    ],
  ];
  // collectGroups reports member IDs even when collectProcesses cannot read them.
  for (const [name, groups, procs, totals, read] of rows) {
    const lane = present(
      lanes(groups, procs, c, 0, undefined, [], read)[0],
      name,
    );
    expect({
      name,
      totals: [lane.rss, lane.cpu, lane.swap, lane.tasks],
    }).toEqual({ name, totals });
  }
});

test("an agent at the configured root requires reported child processes", () => {
  for (const measured of [false, true]) {
    const root = groupSnapshot({
      path: ".",
      name: "agent.service",
      kernelPath: "/app.slice/agent.service",
      pids: [40],
      cpuPercent: measured ? 7 : null,
      swap: measured ? 8 : null,
      tasks: measured ? 9 : null,
    });
    const child = groupSnapshot({
      path: "child",
      name: "child",
      kernelPath: `${root.kernelPath}/child`,
      pids: [41],
    });
    const proc = processSnapshot({
      pid: 40,
      group: root.kernelPath,
      cpuPercent: 10,
      rss: 1024,
      swap: 20,
      threads: 2,
    });
    const lane = present(
      lanes(
        [root, child],
        [proc],
        defaults(),
        8,
        undefined,
        [],
        "incomplete",
      )[0],
      "root lane",
    );
    expect([lane.rss, lane.cpu, lane.swap, lane.tasks]).toEqual(
      measured ? [null, 7, 8, 9] : [null, null, null, null],
    );
    expect([
      lane.builds,
      lane.rustc,
      lane.cargo,
      lane.tests,
      lane.linkers,
      lane.sccache,
    ]).toEqual([null, null, null, null, null, null]);
  }
});

test("service lanes share scope completeness and preserve measured group counters", () => {
  const c = defaults();
  for (const suffix of ["scope", "service"]) {
    const group = groupSnapshot({
      path: `app.slice/agent.${suffix}`,
      name: `agent.${suffix}`,
      kernelPath: `/app.slice/agent.${suffix}`,
      pids: [40, 41],
      cpuPercent: null,
      swap: null,
      tasks: null,
    });
    const a = processSnapshot({
      pid: 40,
      group: group.kernelPath,
      rss: 1024,
      cpuPercent: 10,
      swap: 20,
      threads: 2,
    });
    const b = processSnapshot({
      pid: 41,
      group: group.kernelPath,
      rss: 2048,
      cpuPercent: 15,
      swap: 30,
      threads: 3,
    });
    const rows: [Proc[], Partial<Group>, (number | null)[], ProcessRead][] = [
      [[a, b], {}, [3072, 25, 50, 5], "complete"],
      [[a], {}, [1024, 10, 20, 2], "complete"],
      [[a], {}, [null, null, null, null], "incomplete"],
      [
        [a],
        { cpuPercent: 0, swap: 0, tasks: 0 },
        [null, 0, 0, 0],
        "incomplete",
      ],
    ];
    for (const [procs, counters, expected, read] of rows) {
      const lane = present(
        lanes([{ ...group, ...counters }], procs, c, 0, undefined, [], read)[0],
        suffix,
      );
      expect([lane.rss, lane.cpu, lane.swap, lane.tasks]).toEqual(expected);
    }
  }
});

test("an unread cgroup tree leaves the memory cap unknown rather than unlimited", () => {
  const c = defaults();
  const covered = groupSnapshot({
    path: "agents.slice/a.scope",
    name: "a.scope",
    pids: [1],
    max: null,
  });
  const proc = processSnapshot({ pid: 1, group: "/agents.slice/a.scope" });
  expect(effectiveMax([covered], "agents.slice/a.scope")).toEqual({
    max: null,
    known: true,
  });
  expect(effectiveMax([], "agents.slice/a.scope")).toEqual({
    max: null,
    known: false,
  });
  const scoped = present(lanes([covered], [proc], c)[0], "the scoped lane");
  expect([scoped.memoryMax, scoped.memoryMaxKnown]).toEqual([null, true]);
  const escaped = present(
    lanes([], [processSnapshot({ pid: 1, group: "/app.slice/x.scope" })], c)[0],
    "the escaped lane",
  );
  expect([escaped.memoryMax, escaped.memoryMaxKnown]).toEqual([null, false]);
});

// An agent without a `.scope` group of its own (`systemd-run --user` without
// `--scope`, a user `.service`) takes a lane keyed by its absolute kernel
// cgroup path, which root-relative group paths never match on their own.
const kernelRoot = "/user.slice/user-1000.slice/user@1000.service";

test("a group-less agent lane reports the 512 MiB cap of the service it runs in", () => {
  const c = defaults();
  const groups = [
    groupSnapshot({ path: ".", name: "user@1000.service", parent: "." }),
    groupSnapshot({ path: "app.slice", name: "app.slice", parent: "." }),
    groupSnapshot({
      path: "app.slice/agent.service",
      name: "agent.service",
      parent: "app.slice",
      pids: [7],
      max: 512 * 1024 * 1024,
      kernelPath: `${kernelRoot}/app.slice/agent.service`,
    }),
  ];
  const proc = processSnapshot({
    pid: 7,
    group: `${kernelRoot}/app.slice/agent.service`,
  });
  const lane = present(lanes(groups, [proc], c)[0], "the agent lane");
  expect([lane.memoryMax, lane.memoryMaxKnown, lane.dangerous]).toEqual([
    512 * 1024 * 1024,
    true,
    true,
  ]);
});

test('a root kernelPath of "/" still covers a group-less lane\'s absolute path', () => {
  const c = defaults();
  const groups = [
    groupSnapshot({
      path: ".",
      name: "mount-root",
      parent: ".",
      kernelPath: "/",
      max: 2 * 1024 * 1024 * 1024,
    }),
  ];
  const proc = processSnapshot({ pid: 9, group: "/app.slice/agent.service" });
  const lane = present(lanes(groups, [proc], c)[0], "the agent lane");
  expect([lane.memoryMax, lane.memoryMaxKnown]).toEqual([
    2 * 1024 * 1024 * 1024,
    true,
  ]);
});

test("a group-less lane's cap is its nearest covering group's, not a looser root's", () => {
  const c = defaults();
  const groups = [
    groupSnapshot({
      path: ".",
      name: "user@1000.service",
      parent: ".",
      kernelPath: kernelRoot,
      max: null,
    }),
    groupSnapshot({
      path: "app.slice",
      name: "app.slice",
      parent: ".",
      kernelPath: `${kernelRoot}/app.slice`,
      max: null,
    }),
    groupSnapshot({
      path: "app.slice/agent.service",
      name: "agent.service",
      parent: "app.slice",
      pids: [7],
      max: 512 * 1024 * 1024,
      kernelPath: `${kernelRoot}/app.slice/agent.service`,
    }),
    // A sibling service whose kernelPath is not an ancestor of the process's:
    // it must never be picked as covering, however its own cap compares.
    groupSnapshot({
      path: "other.slice/sibling.service",
      name: "sibling.service",
      parent: "other.slice",
      kernelPath: `${kernelRoot}/other.slice/sibling.service`,
      max: 1024,
    }),
  ];
  const proc = processSnapshot({
    pid: 7,
    group: `${kernelRoot}/app.slice/agent.service`,
  });
  const lane = present(lanes(groups, [proc], c)[0], "the agent lane");
  expect([lane.memoryMax, lane.memoryMaxKnown]).toEqual([
    512 * 1024 * 1024,
    true,
  ]);
});

test("an agent outside the configured root does not read as known-unlimited", () => {
  const c = defaults();
  const groups = [
    groupSnapshot({
      path: ".",
      name: "user@1000.service",
      parent: ".",
      kernelPath: kernelRoot,
    }),
  ];
  const proc = processSnapshot({
    pid: 8,
    group: "/user.slice/user-1000.slice/session-2.scope",
  });
  const lane = present(lanes(groups, [proc], c)[0], "the agent lane");
  expect(lane.memoryMaxKnown).toBe(false);
});

test("a lane with no configured account leaves that part out of its name", () => {
  const c = defaults();
  const group = "/agents.slice/a.scope";
  const lane = present(
    lanes(
      [
        groupSnapshot({
          path: "agents.slice/a.scope",
          name: "a.scope",
          pids: [1],
        }),
      ],
      [processSnapshot({ pid: 1, group, cwd: "/repo/kendex", env: {} })],
      c,
    )[0],
    "the lane",
  );
  expect([lane.account, lane.name]).toEqual([null, "claude kendex"]);
});

test("a blocked lane counts its waiting tasks and names the resource they wait on", () => {
  const c = defaults();
  const psi = (io: number, memory: number) => ({
    cpu: { some: 1, full: 0, total: 0 },
    io: { some: io, full: 0, total: 0 },
    memory: { some: memory, full: 0, total: 0 },
  });
  const group = "/agents.slice/a.scope";
  const procs = [
    processSnapshot({ pid: 1, group, state: "D" }),
    processSnapshot({ pid: 2, group, state: "D" }),
    processSnapshot({ pid: 3, group, state: "S" }),
  ];
  const base = {
    path: "agents.slice/a.scope",
    name: "a.scope",
    pids: [1, 2, 3],
  };
  const on = (io: number, memory: number) =>
    present(
      lanes(
        [groupSnapshot({ ...base, pressure: psi(io, memory) })],
        procs,
        c,
      )[0],
      "the blocked lane",
    );
  const storage = on(40, 5);
  expect([storage.state, storage.blocked, storage.blockedOn]).toEqual([
    "blocked",
    2,
    "io",
  ]);
  expect(on(5, 40).blockedOn).toBe("memory");
  expect(lanes([groupSnapshot(base)], procs, c)[0]?.blockedOn).toBeNull();
});

test("a configured pane address is the address, not a key into the server", () => {
  const c = defaults();
  const groups = [groupSnapshot({ path: "a.scope", name: "a.scope" })];
  // `paneEnv` reads VSYS_PANE first, and that carries an address rather than a
  // pane id — which is what this project's own naming test asserts wins.
  const configured = processSnapshot({
    pid: 1,
    group: "a.scope",
    tool: "claude",
    env: { VSYS_PANE: "work:2.1" },
  });
  const handle = processSnapshot({
    pid: 2,
    group: "b.scope",
    tool: "claude",
    env: { TMUX_PANE: "%12" },
  });
  const panes = new Map([["%12", { address: "work:3.2", window: "build" }]]);
  const byAddress = present(
    lanes(groups, [configured], c, 0, tmuxRead(panes))[0],
    "the lane configured by address",
  );
  // A configured address already names the target and must survive without a
  // handle lookup.
  expect({ pane: byAddress.pane, address: byAddress.address }).toEqual({
    pane: "work:2.1",
    address: "work:2.1",
  });
  // What it cannot give is a window name: only the server knows those, and it
  // was not asked about this pane.
  expect(byAddress.window).toBe("");
  // A handle still resolves through the server, which is the other half.
  const byHandle = present(
    lanes(
      [groupSnapshot({ path: "b.scope", name: "b.scope" })],
      [handle],
      c,
      0,
      tmuxRead(panes),
    )[0],
    "the lane with a pane handle",
  );
  expect({ address: byHandle.address, window: byHandle.window }).toEqual({
    address: "work:3.2",
    window: "build",
  });
});

test("a lane's tmux server is judged running, stopped or unknown, and only its own resolves its handle", () => {
  const c = defaults();
  const groups = [groupSnapshot({ path: "a.scope", name: "a.scope" })];
  const path = "/tmp/tmux-1000/default";
  // The server vsys read, named the way the collector names it: from the
  // `TMUX` of vsys's own shell rather than written out by hand, so a test
  // cannot agree with a lane by a spelling production does not use.
  const ours = serverPart(`${path},4242,3`);
  const panes = new Map([["%9", { address: "work:1.1", window: "build" }]]);
  // The agent inherited its `TMUX` from a pane its server opened, so a
  // running server started before it.
  const agent = (tmux: string | null) =>
    processSnapshot({
      pid: 1,
      start: 200,
      group: "a.scope",
      tool: "claude",
      env:
        tmux === null ? { TMUX_PANE: "%9" } : { TMUX_PANE: "%9", TMUX: tmux },
    });
  const tmuxServer = (pid: number, start: number) =>
    processSnapshot({
      pid,
      start,
      comm: "tmux: server",
      command: ["/usr/bin/tmux"],
      group: "/user.slice/tmux-spawn.scope",
      tool: null,
    });
  const resolved = { address: "work:1.1", window: "build" };
  const unresolved = { address: "", window: "" };
  // The row, the server vsys read, the lane's `TMUX`, the processes beside
  // the agent, how much of the process table was read, then what the lane
  // earns. A `%9` resolves against vsys's server only when nothing says the
  // lane's server is another one or gone: a stopped server's socket may be
  // served by a newer one, whose `%9` is a stranger's pane.
  type Row = [
    string,
    string,
    string | null,
    Proc[],
    ProcessRead,
    Lane["server"],
    boolean,
    { address: string; window: string },
  ];
  const rows: Row[] = [
    // Another client of vsys's own server, in another session.
    [
      "same server",
      ours,
      `${path},4242,7`,
      [],
      "complete",
      "running",
      false,
      resolved,
    ],
    [
      "other server, running",
      ours,
      "/tmp/tmux-1000/other,777,0",
      [tmuxServer(777, 50)],
      "complete",
      "running",
      true,
      unresolved,
    ],
    // One server listens on a path, and vsys's own holds this one, so the
    // lane's server has stopped whatever process now has its pid.
    [
      "restarted on the same path",
      ours,
      `${path},777,0`,
      [tmuxServer(777, 50)],
      "complete",
      "stopped",
      true,
      unresolved,
    ],
    [
      "other server, gone",
      ours,
      "/tmp/tmux-1000/other,777,0",
      [],
      "complete",
      "stopped",
      true,
      unresolved,
    ],
    // vsys outside tmux names no server to compare against, so the lane's
    // own pid is the only evidence.
    [
      "outside, running",
      "",
      `${path},777,0`,
      [tmuxServer(777, 50)],
      "complete",
      "running",
      false,
      resolved,
    ],
    [
      "outside, gone",
      "",
      `${path},777,0`,
      [],
      "complete",
      "stopped",
      true,
      unresolved,
    ],
    // A process that started after the agent cannot be the server whose
    // `TMUX` it inherited: the pid was reused, which the holder shows
    // whatever else the read missed.
    [
      "outside, pid reused, read incomplete",
      "",
      `${path},777,0`,
      [tmuxServer(777, 300)],
      "incomplete",
      "stopped",
      true,
      unresolved,
    ],
    // An agent that outlived its server starts this one with the stale
    // `TMUX`, after the pid went to a process that is no tmux server.
    [
      "outside, inherited stale, pid held by another process",
      "",
      `${path},777,0`,
      [
        processSnapshot({
          pid: 777,
          start: 100,
          comm: "sleep",
          command: ["sleep", "600"],
          group: "/user.slice/other.scope",
          tool: null,
        }),
      ],
      "incomplete",
      "stopped",
      true,
      unresolved,
    ],
    // An incomplete read cannot show the server absent.
    [
      "outside, read incomplete",
      "",
      `${path},777,0`,
      [],
      "incomplete",
      "unknown",
      false,
      resolved,
    ],
    // A boundary vsys cannot see is not one it refuses at.
    [
      "lane names no server",
      ours,
      null,
      [],
      "complete",
      "unknown",
      false,
      resolved,
    ],
  ];
  for (const [row, socket, tmux, others, read, server, elsewhere, at] of rows) {
    const lane = present(
      lanes(
        groups,
        [agent(tmux), ...others],
        c,
        0,
        tmuxRead(panes, socket),
        [],
        read,
      ).find((l) => l.mainPid === 1),
      row,
    );
    expect({
      row,
      server: lane.server,
      elsewhere: lane.elsewhere,
      address: lane.address,
      window: lane.window,
    }).toEqual({ row, server, elsewhere, ...at });
  }
});

test("vsys's own pane is marked however the lane's target spells it", () => {
  const c = defaults();
  const groups = [groupSnapshot({ path: "a.scope", name: "a.scope" })];
  const path = "/tmp/tmux-1000/default";
  const socket = serverPart(`${path},4242,3`);
  const ours = `${path},4242,0`;
  // vsys draws in `%146`, which this server calls `vsys:2.1` in a window named
  // `build`. `vsys:3` is a window of two panes, neither of them vsys's, and
  // another session uses the window name `build` again.
  const panes = new Map([
    ["%146", { address: "vsys:2.1", window: "build" }],
    ["%30", { address: "vsys:3.1", window: "editor" }],
    ["%31", { address: "vsys:3.2", window: "editor" }],
    ["%40", { address: "work:1.1", window: "build" }],
  ]);
  const asRead = { socket, own: "%146", byId: panes };
  const agent = (env: Record<string, string>) =>
    processSnapshot({ pid: 1, group: "a.scope", tool: "claude", env });
  const mark = (env: Record<string, string>, read = asRead) =>
    lanes(groups, [agent(env)], c, 0, read)[0]?.self;
  // The row's name, what the lane's own environment held, and the answer it
  // earns. Every one of these targets is a target tmux takes, so the mark
  // rests on which pane the target reaches and never on how it was spelled.
  type Row = [string, Record<string, string>, Lane["self"]];
  const rows: Row[] = [
    // vsys's own pane, in each spelling of it.
    ["address", { VSYS_PANE: "vsys:2.1" }, "yes"],
    ["window by name", { VSYS_PANE: "vsys:build.1" }, "yes"],
    ["pane left to tmux", { VSYS_PANE: "vsys:2" }, "yes"],
    ["exact match", { VSYS_PANE: "=vsys:2.1" }, "yes"],
    ["exact window name", { VSYS_PANE: "=vsys:=build.1" }, "yes"],
    // Another pane, in the same spellings. The map names it, vsys's own is
    // not it, and the lane keeps its terminal.
    ["another address", { VSYS_PANE: "vsys:3.1" }, "no"],
    ["another window by name", { VSYS_PANE: "vsys:editor.2" }, "no"],
    // Two panes, and vsys's own is neither, so which one tmux would pick does
    // not change the answer.
    ["another window, pane left to tmux", { VSYS_PANE: "vsys:3" }, "no"],
    // A window name belongs to its session, so this is a third pane again.
    [
      "that window name in another session",
      { VSYS_PANE: "work:build.1" },
      "no",
    ],
    // The map cannot say which pane these name: no session to match on, a name
    // tmux would match as a prefix, and a window this map does not hold. Each
    // could be vsys's own, so vsys says it cannot tell rather than `no`, which
    // is the answer that would run the capture against its own pane.
    ["no session", { VSYS_PANE: "2.1" }, "unknown"],
    ["window by prefix", { VSYS_PANE: "vsys:bui.1" }, "unknown"],
    ["a window the map does not hold", { VSYS_PANE: "vsys:9.1" }, "unknown"],
    // The same target, from a lane whose own shell tmux put in vsys's pane.
    // That handle settles what the target could not.
    [
      "unresolved, shell in vsys's pane",
      { VSYS_PANE: "vsys:bui.1", TMUX_PANE: "%146" },
      "yes",
    ],
    // And from a lane whose shell is elsewhere, which leaves it undecided:
    // the reader's target still might be vsys's pane spelled that way.
    [
      "unresolved, shell in another pane",
      { VSYS_PANE: "vsys:bui.1", TMUX_PANE: "%30" },
      "unknown",
    ],
  ];
  for (const [row, env, self] of rows)
    expect({ row, self: mark({ TMUX: ours, ...env }) }).toEqual({ row, self });
  // A window of two panes, one of them vsys's own, with the pane index left
  // out. tmux sends the capture to whichever pane is active and the map does
  // not say which that is, so the target may be vsys's own pane.
  const split = {
    ...asRead,
    byId: new Map([
      ["%146", { address: "vsys:2.1", window: "build" }],
      ["%147", { address: "vsys:2.2", window: "build" }],
    ]),
  };
  expect(mark({ TMUX: ours, VSYS_PANE: "vsys:2" }, split)).toBe("unknown");
  // Unless the lane's own shell is the pane vsys draws in.
  expect(
    mark({ TMUX: ours, VSYS_PANE: "vsys:2", TMUX_PANE: "%146" }, split),
  ).toBe("yes");
  // A `list-panes` that failed leaves no map, so no address spelling resolves
  // at all. The handle tmux exported into the lane's own pane is what is left,
  // and it names the pane vsys draws in.
  const lost = { ...asRead, byId: new Map() };
  expect(
    mark({ TMUX: ours, VSYS_PANE: "vsys:build.1", TMUX_PANE: "%146" }, lost),
  ).toBe("yes");
  // A lane on a server known to differ is still answered `no`: `elsewhere`
  // stops it earlier, and no spelling of a stranger's pane changes that.
  expect(
    mark({ TMUX: "/tmp/tmux-1000/other,777,0", VSYS_PANE: "vsys:build.1" }),
  ).toBe("no");
  // A vsys drawing in no pane, holding a target the map cannot resolve. Every
  // lane above reaches `no` through a target the map did resolve; this one has
  // nothing resolved to compare, and is still `no` because a vsys that draws
  // in no pane has no screen to nest and nothing to collide with.
  expect(ownPaneMark("vsys:bui.1", "", false, panes, null)).toBe("no");
  // A read that came back with the window's other pane but not vsys's own row,
  // which is what a vsys drawing in a tmux popup gets. A window-shaped target
  // names that window, and tmux would send the capture to whichever pane is
  // active there, which may be vsys's own. The map never said where vsys
  // draws, so it cannot rule that out and may not answer `no`.
  const partial = new Map([["%99", { address: "vsys:2.2", window: "build" }]]);
  expect(ownPaneMark("vsys:2", "%146", false, partial, null)).toBe("unknown");
  // A handle target is settled against vsys's own handle with no map at all,
  // so the same partial read still answers `no` and the guard above cannot be
  // widened into one that refuses every lane after a partial read.
  expect(ownPaneMark("%99", "%146", false, partial, null)).toBe("no");
  // These targets can reach vsys’s own pane. The own-pane guard must follow
  // tmux target semantics rather than compare only raw spelling.
  expect(ownPaneMark("%00146", "%146", false, panes, null)).toBe("yes");
  // A handle in the pane component, which tmux resolves without reference to
  // the window beside it, against a server holding a window whose literal name
  // is that whole dotted string.
  const collide = new Map([
    ["%146", { address: "vsys:2.1", window: "build" }],
    ["%9", { address: "vsys:5.1", window: "build.%146" }],
  ]);
  expect(ownPaneMark("vsys:build.%146", "%146", false, collide, null)).toBe(
    "yes",
  );
  // A bare `+` is the next window to tmux, not the window named `+`, and a
  // server can hold both readings at once. vsys cannot tell which pane tmux
  // would reach, so it says so rather than naming the window it can see.
  const relative = new Map([
    ["%1", { address: "vsys:1.0", window: "other" }],
    ["%2", { address: "vsys:2.0", window: "+" }],
  ]);
  expect(ownPaneMark("vsys:+", "%1", false, relative, null)).toBe("unknown");
  // The exact-match prefix names that window in tmux and here alike, so it
  // stays decided and the lane keeps its terminal.
  expect(ownPaneMark("vsys:=+", "%1", false, relative, null)).toBe("no");
  // A special pane suffix beside a window literally named for the whole
  // string. tmux stays in `build`, where vsys's own pane sits, so naming the
  // other window's pane and answering `no` would run the capture into vsys's
  // own screen.
  const suffix = new Map([
    ["%0", { address: "tst:0.0", window: "build" }],
    ["%1", { address: "tst:0.1", window: "build" }],
    ["%2", { address: "tst:1.0", window: "build.{last}" }],
  ]);
  expect(ownPaneMark("tst:build.{last}", "%0", false, suffix, null)).toBe(
    "unknown",
  );
});

test("the pane vsys draws in is marked on the lane, in either form it carries", () => {
  const c = defaults();
  const groups = ["a", "b", "d", "e"].map((n) =>
    groupSnapshot({ path: `${n}.scope`, name: `${n}.scope` }),
  );
  const path = "/tmp/tmux-1000/default";
  const socket = serverPart(`${path},4242,3`);
  // vsys draws in `%146`, which this server calls `vsys:2.1`.
  const panes = new Map([
    ["%146", { address: "vsys:2.1", window: "vsys" }],
    ["%12", { address: "work:1.1", window: "build" }],
  ]);
  const ours = `${path},4242,0`;
  const theirs = "/tmp/tmux-1000/other,777,0";
  /** vsys's own pane, in the two forms a lane can carry it. */
  const own = "%146";
  const ownAt = "vsys:2.1";
  const agent = (pid: number, scope: string, env: Record<string, string>) =>
    processSnapshot({ pid, group: `${scope}.scope`, tool: "claude", env });
  const asRead = { socket, own, byId: panes };
  // The two forms a lane carries vsys's own pane, against the three things a
  // lane can say about its server. One rule decides every row: the capture
  // and the switch run against vsys's own server, so a pane string matching
  // vsys's own reaches vsys's own pane whatever server handed it out, and the
  // mark is made unless the lane is known to be on another server. The lane
  // that names none is marked for that reason, not refused for naming none.
  // The address the lane resolves to is a separate question: only a lane on a
  // known other server resolves to nothing.
  // The row's name, the lane's own environment, then the three it earns:
  // whether it is vsys's own pane, whether it is on another server, and the
  // address it resolves to. `ours` and `theirs` name the server it sat on.
  type Row = [string, Record<string, string>, Lane["self"], boolean, string];
  const rows: Row[] = [
    ["handle, ours", { TMUX: ours, TMUX_PANE: own }, "yes", false, ownAt],
    ["address, ours", { TMUX: ours, VSYS_PANE: ownAt }, "yes", false, ownAt],
    ["handle, theirs", { TMUX: theirs, TMUX_PANE: own }, "no", true, ""],
    ["address, theirs", { TMUX: theirs, VSYS_PANE: ownAt }, "no", true, ""],
    ["handle, no server", { TMUX_PANE: own }, "yes", false, ownAt],
    ["address, no server", { VSYS_PANE: ownAt }, "yes", false, ownAt],
  ];
  for (const [row, env, self, elsewhere, address] of rows) {
    const lane = present(
      lanes(groups, [agent(1, "a", env)], c, 0, asRead)[0],
      "the lane",
    );
    expect({
      row,
      self: lane.self,
      elsewhere: lane.elsewhere,
      address: lane.address,
    }).toEqual({ row, self, elsewhere, address });
  }
  const env = { TMUX: ours };
  // The shell vsys runs in, which is an agent lane like any other: it exports
  // the handle tmux gave it.
  const byHandle = agent(1, "a", { ...env, TMUX_PANE: own });
  // A reader who configured `VSYS_PANE` carries the same pane as an address,
  // and a comparison against the handle alone would not recognise it.
  const byAddress = agent(2, "b", { ...env, VSYS_PANE: ownAt });
  // A pane on vsys's own server that is not the one vsys draws in: the server
  // matching is what the mark rests on, never what it is.
  const other = agent(3, "d", { ...env, TMUX_PANE: "%12" });
  // The same in the address form. With the map in hand vsys knows its own
  // address, so an address that is not it is a settled `no` rather than the
  // undecided answer the failed read gives below.
  const otherAddress = agent(4, "e", { ...env, VSYS_PANE: "work:1.1" });
  const lot = [byHandle, byAddress, other, otherAddress];
  const read = lanes(groups, lot, c, 0, asRead);
  expect(read.map((lane) => lane.self)).toEqual(["yes", "yes", "no", "no"]);
  // Outside tmux vsys occupies no pane, so no lane is its own screen and every
  // one of them is still readable. Nothing is undecided either: a vsys that
  // draws in no pane has no comparison left to fail.
  const outside = lanes(groups, lot, c, 0, { ...asRead, own: "" });
  expect(outside.map((lane) => lane.self)).toEqual(["no", "no", "no", "no"]);
  // With no pane map, handles compare directly against the environment; an
  // address stays undecided. Refusing every handle after a failed read would
  // also hide terminals that are known to differ.
  const refused = lanes(groups, [byHandle, byAddress, other], c, 0, {
    ...asRead,
    byId: new Map(),
  });
  expect(refused.map((lane) => lane.self)).toEqual(["yes", "unknown", "no"]);
  // The lane keeps the address the reader configured either way: the map is
  // what vsys lost, not what the reader typed.
  expect(refused[1]?.pane).toBe(ownAt);
});

test("only a slice the probe found absent or masked turns off the escape comparison", () => {
  const c = defaults();
  const probe = (failure: Capability["failure"]): Capability[] => [
    {
      id: "agent-slice",
      available: failure === null,
      failure,
      source: "/fixture/agents.slice",
      detail: "",
    },
  ];
  // A non-scope group in a slice nothing watches: only the escape rule, or the
  // absence of a slice, makes this agent a lane at all.
  const agent = processSnapshot({
    pid: 7,
    group: "/background.slice/a.service",
  });
  const helper = processSnapshot({
    pid: 8,
    group: "/background.slice/b.service",
    tool: null,
  });
  const rows: [string, Capability[], boolean, [string, boolean][]][] = [
    ["present", probe(null), true, [["/background.slice/a.service", true]]],
    // A slice vsys could not read, and a sample recorded before the probe,
    // keep the comparison: a failed read never silences an escaped agent.
    [
      "unreadable",
      probe("unreadable"),
      true,
      [["/background.slice/a.service", true]],
    ],
    ["unrecorded", [], true, [["/background.slice/a.service", true]]],
    [
      "absent",
      probe("absent"),
      false,
      [["/background.slice/a.service", false]],
    ],
    // systemd never starts a masked slice, so no agent is outside it.
    [
      "masked",
      probe("masked"),
      false,
      [["/background.slice/a.service", false]],
    ],
  ];
  for (const [name, capabilities, compared, shown] of rows)
    expect({
      name,
      compared: sliceCompared(capabilities),
      lanes: lanes([], [agent, helper], c, 0, undefined, capabilities).map(
        (l) => [l.id, l.unconfined],
      ),
    }).toEqual({ name, compared, lanes: shown });
});

const fixtures: ReturnType<typeof fixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.cleanup();
});

// cgroup.procs lists 40, 41 and 42. 42 is a short-lived command that exited
// before the process walk reached it, so /proc has no directory for it. The
// walk is complete: every process that exists was read.
test("a member that exited before the process walk leaves the lane's totals known", async () => {
  const f = fixture();
  fixtures.push(f);
  const scope = "agents.slice/run-lane.scope";
  f.group(scope, [40, 41, 42]);
  f.proc(40, scope, { ticks: 10 });
  f.proc(41, scope, {
    command: ["rustc", "--crate-name", "x"],
    comm: "rustc",
    parent: 40,
  });
  const s = await new Collector(f.config, 100, 4096).sample(1000);
  expect([s.processRead, s.errors]).toEqual(["complete", []]);
  const lane = s.lanes[0];
  const fleet = buildLoad(s, f.config);
  const row = laneBuilds(s, f.config).find((r) => r.id === scope);
  expect({
    fleetBuilds: fleet.builds,
    laneRowBuilds: row?.builds,
    rustc: lane?.rustc,
    rss: lane?.rss,
    age: lane?.age === null ? null : "known",
    state: lane?.state,
  }).toEqual({
    fleetBuilds: 1,
    laneRowBuilds: 1,
    rustc: 1,
    rss: 2 * 10 * 4096,
    age: "known",
    state: "sleeping",
  });
});

// Every pid the lane's cgroup reports was read, but the walk as a whole is
// incomplete: another process's stat could not be read, or the proc mount
// may hide processes.
test("a fully read lane keeps its totals when the walk misses another process", async () => {
  for (const cause of ["unreadable process", "hidepid"]) {
    const f = fixture();
    fixtures.push(f);
    const scope = "agents.slice/run-lane.scope";
    f.group(scope, [40, 41]);
    f.proc(40, scope, { ticks: 10 });
    f.proc(41, scope, {
      command: ["rustc", "--crate-name", "x"],
      comm: "rustc",
      parent: 40,
    });
    if (cause === "unreadable process")
      mkdirSync(join(f.config.procRoot, "99/stat"), { recursive: true });
    else
      appendFileSync(
        join(f.config.procRoot, "self/mountinfo"),
        `3 1 0:3 / ${f.config.procRoot} rw - proc proc rw,hidepid=2\n`,
      );
    const s = await new Collector(f.config, 100, 4096).sample(1000);
    const lane = s.lanes.find((l) => l.id === scope);
    const row = laneBuilds(s, f.config).find((r) => r.id === scope);
    expect({
      cause,
      processRead: s.processRead,
      laneRowBuilds: row?.builds,
      rustc: lane?.rustc,
      rss: lane?.rss,
      age: lane?.age === null ? null : "known",
      state: lane?.state,
      blocked: lane?.blocked,
    }).toEqual({
      cause,
      processRead: "incomplete",
      laneRowBuilds: 1,
      rustc: 1,
      rss: 2 * 10 * 4096,
      age: "known",
      state: "sleeping",
      blocked: 0,
    });
  }
});
