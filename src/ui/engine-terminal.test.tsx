import { expect, test } from "bun:test";
import { join } from "node:path";
import { act } from "react";
import { EngineReader, engineAbsent } from "../collect/hc";
import { defaults } from "../config/config";
import type { LaneCommand } from "../model/actions";
import { agentRows, laneProjection } from "../model/lanes";
import type { Capability, EngineDetail, Snapshot } from "../model/types";
import {
  emptySnapshot,
  fixture,
  groupSnapshot,
  processSnapshot,
} from "../test/fixture";
import { mount, selectedRow } from "../test/harness";
import { present } from "../test/present";
import { findLanes } from "./agents";

const address = "t89d";
const coreA = "fixture-core-a";
const coreB = "fixture-core-b";
const keyA = `hc:${coreA}/${address}`;
const keyB = `hc:${coreB}/${address}`;
const scope = "agents.slice/a.scope";
const terminalName = "Review build";
const viewport = { width: 100, height: 42 };
function project(s: Snapshot): Snapshot {
  return {
    ...s,
    ...laneProjection(
      s.groups,
      s.procs,
      defaults(),
      s.system.cores,
      undefined,
      s.capabilities,
      s.processRead,
    ),
  };
}
function sharedSnapshot(): Snapshot {
  const procs = [
    processSnapshot({
      pid: 4201,
      cwd: "/repo/review-worker",
      tty: 7,
      pgrp: 4201,
      tpgid: 4201,
      env: { AGENT_RUNTIME_TERMINAL: `${coreA}/${address}` },
    }),
    processSnapshot({
      pid: 4202,
      cwd: "/repo/docs-worker",
      tty: 8,
      pgrp: 4202,
      tpgid: 4202,
      env: { AGENT_RUNTIME_TERMINAL: `${coreB}/${address}` },
    }),
  ];
  return project({
    ...emptySnapshot(),
    groups: [groupSnapshot({ pids: procs.map(({ pid }) => pid) })],
    procs,
  });
}

type Screen = Awaited<ReturnType<typeof mount>>;
const openTerminal = async (t: Screen) => {
  await t.settle();
  await t.press("j");
  await t.press("j");
  expect(selectedRow(t.frame())).toContain("Terminal");
  await t.press("enter");
};

test("Agents keeps both engine rows and their selection when the cgroup and terminal address coincide", async () => {
  const s = sharedSnapshot();
  const c = { ...defaults(), sort: "name" as const, writeMode: true };
  expect(s.lanes.map(({ id, pids }) => [id, pids])).toEqual([
    [scope, [4201, 4202]],
  ]);
  expect(
    findLanes(agentRows(s), address, c).map(({ mainPid }) => mainPid),
  ).toEqual([4201, 4202]);
  expect(findLanes(agentRows(s), coreB, c).map(({ rowKey }) => rowKey)).toEqual(
    [keyB],
  );
  const actions: LaneCommand[] = [];
  const t = await mount(s, c, viewport, {
    onAction: async (command) => {
      actions.push(command);
    },
  });
  try {
    await t.press("2");
    const lines = t.frame().split("\n");
    const first = present(
      lines.find((line) => line.includes("4201")),
      "first row",
    );
    const second = present(
      lines.find((line) => line.includes("4202")),
      "second row",
    );
    expect(first).toContain(address);
    expect(second).toContain(address);
    expect(t.frame()).not.toContain(terminalName);
    expect(selectedRow(t.frame())).toContain("4201");
    await t.press("j");
    await t.press(c.keys.hold);
    await t.update(
      project({
        ...s,
        time: 2000,
        procs: s.procs.map((proc) =>
          proc.pid === 4202 ? { ...proc, cwd: "/repo/zz-docs-worker" } : proc,
        ),
      }),
    );
    expect(selectedRow(t.frame())).toContain("4202");
    expect(t.frame().indexOf("4201")).toBeLessThan(t.frame().indexOf("4202"));
    await t.press(c.keys.details);
    expect(selectedRow(t.frame())).toContain(address);
    await t.press("enter");
    await openTerminal(t);
    expect(t.frame()).toContain(coreB);
    expect(t.frame()).not.toContain(coreA);
    await t.press("j");
    await t.press("j");
    expect(selectedRow(t.frame())).toContain("Actions");
    await t.press("enter");
    await t.press("j");
    expect(selectedRow(t.frame())).toContain("Freeze");
    await t.press("enter");
    await t.press("enter");
    expect(actions).toMatchObject([
      { action: "Freeze", laneId: scope, mainPid: 4201 },
    ]);
  } finally {
    await t.close();
  }
});

test("Home lists the physical cgroup once and opens its matching projected agent", async () => {
  const s = sharedSnapshot();
  const c = defaults();
  const t = await mount(s, c, { width: 160, height: 42 });
  try {
    await t.press(c.keys.busiest);
    expect(selectedRow(t.frame())).toContain("4201");
    expect(t.frame()).not.toContain("4202");
    await t.press("enter");
    await openTerminal(t);
    expect(t.frame()).toContain(coreA);
    expect(t.frame()).not.toContain(coreB);
  } finally {
    await t.close();
  }
});

test("Home opens the Herdr child that supplies its account when a tmux launcher leads the scope", async () => {
  const launcher = processSnapshot({
    pid: 4200,
    tool: null,
    comm: "bash",
    command: ["/bin/bash"],
    env: { TMUX_PANE: "%9" },
  });
  const child = processSnapshot({
    pid: 4201,
    ppid: launcher.pid,
    start: 200,
    env: {
      CLAUDE_CONFIG_DIR: "/accounts/review",
      AGENT_RUNTIME_TERMINAL: `${coreA}/${address}`,
    },
  });
  const snapshot = {
    ...emptySnapshot(),
    groups: [groupSnapshot({ pids: [launcher.pid, child.pid] })],
    procs: [launcher, child],
  };
  const s = {
    ...snapshot,
    ...laneProjection(snapshot.groups, snapshot.procs, defaults(), 8, {
      own: "%1",
      socket: "",
      byId: new Map([["%9", { address: "review:1.1", window: "Review" }]]),
    }),
  };
  const c = defaults();
  const calls: string[] = [];
  const t = await mount(
    s,
    c,
    { width: 160, height: 42 },
    {
      onCapture: async (pane) => {
        calls.push(`capture ${pane}`);
        return ["TMUX PANE OUTPUT"];
      },
      onEngineDetail: async (key, laneId) => {
        calls.push(`Herdr detail ${key} ${laneId}`);
        return { kind: "proved", name: terminalName, lines: ["HERDR OUTPUT"] };
      },
    },
  );
  try {
    await t.press(c.keys.busiest);
    expect(selectedRow(t.frame())).toContain("4200");
    await t.press("enter");
    await openTerminal(t);
    expect(t.frame()).toContain("HERDR OUTPUT");
    expect(calls).toEqual([`Herdr detail ${keyA} ${scope}`]);
  } finally {
    await t.close();
  }
});

test("open detail loses access when its terminal key moves to a different cgroup", async () => {
  const s = sharedSnapshot();
  const request = Promise.withResolvers<EngineDetail>();
  const captures: [string, string][] = [];
  const t = await mount(s, defaults(), viewport, {
    onEngineDetail: (key, laneId) => {
      captures.push([key, laneId]);
      return request.promise;
    },
    onEngineJump: async () => {
      throw new Error("Jump reached a different cgroup");
    },
  });
  try {
    await t.press("2");
    await t.press("enter");
    await openTerminal(t);
    expect(captures).toEqual([[keyA, scope]]);
    const otherScope = "agents.slice/b.scope";
    const next = project({
      ...s,
      time: 2000,
      groups: [
        groupSnapshot({ pids: [4202] }),
        groupSnapshot({ path: otherScope, name: "b.scope", pids: [4201] }),
      ],
      procs: s.procs.map((p) =>
        p.pid === 4201 ? { ...p, group: `/${otherScope}` } : p,
      ),
    });
    expect(agentRows(next).find((lane) => lane.rowKey === keyA)?.id).toBe(
      otherScope,
    );
    await t.update(next);
    await act(async () =>
      request.resolve({
        kind: "proved",
        name: "Previous cgroup",
        lines: ["PREVIOUS CGROUP SCREEN"],
      }),
    );
    await t.ui.renderOnce();
    expect(t.frame()).toContain("This agent is no longer in the sample.");
    expect(t.frame()).not.toContain("Go to terminal");
    expect(t.frame()).not.toContain("PREVIOUS CGROUP SCREEN");
    expect(captures).toEqual([[keyA, scope]]);
  } finally {
    await t.close();
  }
});

test("an agent in tmux keeps its pane capture and switch when its launcher exported a Herdr claim", async () => {
  const proc = processSnapshot({
    pid: 4201,
    env: {
      AGENT_RUNTIME_TERMINAL: `${coreA}/${address}`,
      TMUX_PANE: "%9",
    },
  });
  const snapshot = {
    ...emptySnapshot(),
    groups: [groupSnapshot({ pids: [proc.pid] })],
    procs: [proc],
  };
  const s = {
    ...snapshot,
    ...laneProjection(snapshot.groups, snapshot.procs, defaults(), 8, {
      own: "%1",
      socket: "",
      byId: new Map([
        [
          "%9",
          {
            address: "review:1.1",
            window: "Review",
          },
        ],
      ]),
    }),
  };
  const calls: string[] = [];
  const t = await mount(s, defaults(), viewport, {
    onCapture: async (pane) => {
      calls.push(`capture ${pane}`);
      return ["TMUX PANE OUTPUT"];
    },
    onSwitch: async (pane) => {
      calls.push(`switch ${pane}`);
    },
    onEngineDetail: async () => {
      calls.push("Herdr detail");
      return {
        kind: "proved",
        name: terminalName,
        lines: ["HERDR TERMINAL OUTPUT"],
      };
    },
    onEngineJump: async () => {
      calls.push("Herdr jump");
    },
  });
  try {
    await t.press("2");
    expect(selectedRow(t.frame())).toContain("review:1.1");
    await t.press("enter");
    await openTerminal(t);
    expect(t.frame()).toMatch(/pane review:1\.1.*TMUX PANE OUTPUT/s);
    expect(t.frame()).not.toContain(coreA);
    await t.press("j");
    expect(selectedRow(t.frame())).toContain(
      "moves this terminal to review:1.1",
    );
    await t.press("enter");
    await t.update({ ...s, time: 2000 });
    expect(calls).toEqual(["capture %9", "switch %9", "capture %9"]);
  } finally {
    await t.close();
  }
});

test.each([
  ["default launch title", null, address, true],
  [
    "explicit terminal name",
    terminalName,
    `${address} · ${terminalName}`,
    false,
  ],
] as const)(
  "Agents shows the verified Herdr %s",
  async (_, name, terminal, showsTitle) => {
    // A default agent-runtime Codex launch on Herdr 0.1.23 set the worktree
    // title, while hc get returned null for its explicit name.
    const title = "review-worker";
    const snapshot = sharedSnapshot();
    const agent = present(snapshot.procs[0], "review worker");
    const kernel = fixture();
    try {
      kernel.proc(process.pid, "app.slice", {
        comm: "vsys",
        command: ["/bin/vsys"],
      });
      const stat = Array.from({ length: 22 }, () => "0");
      stat[0] = "S";
      stat[1] = String(agent.ppid);
      stat[2] = String(agent.pid);
      stat[4] = String(agent.tty);
      stat[5] = String(agent.pid);
      stat[17] = "1";
      stat[19] = String(agent.start);
      kernel.write(
        join(kernel.config.procRoot, String(agent.pid), "stat"),
        `${agent.pid} (worker) ${stat.join(" ")}`,
      );

      const replies = {
        server: { core: { id: coreA } },
        get: {
          address,
          created_ms: 40,
          foreground: { pid: agent.pid },
          name,
          screen: "exact",
          state: "live",
          title,
        },
        read: { text: "Review worker ready." },
      };
      const reader = new EngineReader(
        async ([, command]) => {
          if (command !== "server" && command !== "get" && command !== "read")
            throw new Error("Unexpected Herdr request");
          return {
            out: JSON.stringify(replies[command]),
            status: 0,
            error: "",
            timedOut: false,
          };
        },
        () => "/bin/hc",
        {},
      );
      const detail = await reader.detail({
        target: { address, core: coreA },
        agent,
        procRoot: kernel.config.procRoot,
        closed: new AbortController().signal,
        readCore: async () => true,
      });
      if (detail.kind !== "proved") throw new Error(detail.reason);
      const t = await mount(snapshot, defaults(), viewport, {
        onEngineDetail: async () => detail,
      });
      try {
        await t.press("2");
        await t.press("enter");
        await t.settle();
        const fields = t
          .frame()
          .split("\n")
          .map((line) => line.trim().replace(/ {2,}/g, " "));
        expect(fields).toContain(`Terminal ${terminal}`);
        if (showsTitle) expect(fields).toContain(`Terminal title ${title}`);
        else expect(fields).not.toContain(`Terminal title ${title}`);
      } finally {
        await t.close();
      }
    } finally {
      kernel.cleanup();
    }
  },
);

test("a reopened detail shows the latest identity-only answer without the previous name and screen", async () => {
  const s = sharedSnapshot();
  const reason = "Herdr does not have terminal t89d";
  const replies: EngineDetail[] = [
    { kind: "proved", name: terminalName, lines: ["FIRST TERMINAL SCREEN"] },
    { kind: "identity", reason },
  ];
  let reads = 0;
  const t = await mount(s, defaults(), viewport, {
    onEngineDetail: async () => present(replies[reads++], "detail reply"),
    onEngineJump: async () => {
      throw new Error("An identity-only result offered a jump");
    },
  });
  try {
    await t.press("2");
    expect(reads).toBe(0);
    await t.press("enter");
    expect(reads).toBe(1);
    expect(t.frame()).toContain(terminalName);
    await openTerminal(t);
    expect(reads).toBe(1);
    expect(t.frame()).toContain(coreA);
    expect(t.frame()).toContain(address);
    expect(t.frame()).toContain("FIRST TERMINAL SCREEN");
    expect(t.frame()).toContain("Go to terminal");
    await t.update({ ...s, time: 2000 });
    expect(reads).toBe(1);
    expect(t.frame()).toContain("FIRST TERMINAL SCREEN");

    await t.press("escape");
    expect(selectedRow(t.frame())).toContain("4201");
    await t.press("enter");
    expect(reads).toBe(2);
    expect(t.frame()).toContain(reason);
    await openTerminal(t);
    await t.update({ ...s, time: 3000 });
    expect(reads).toBe(2);
    expect(t.frame()).toContain(reason);
    expect(t.frame()).toContain(coreA);
    expect(t.frame()).toContain(address);
    expect(t.frame()).not.toContain(terminalName);
    expect(t.frame()).not.toContain("FIRST TERMINAL SCREEN");
    expect(t.frame()).not.toContain("Go to terminal");
  } finally {
    await t.close();
  }
});

test("engine detail waits through an unread process sample and discards replies after a row change or pin", async () => {
  const s = sharedSnapshot();
  const requestA = Promise.withResolvers<EngineDetail>();
  const requestB = Promise.withResolvers<EngineDetail>();
  const pendingAtPin = Promise.withResolvers<EngineDetail>();
  const ops: [string, string, string][] = [];
  const t = await mount(s, defaults(), viewport, {
    onEngineDetail: (key, laneId) => {
      ops.push(["detail", key, laneId]);
      if (key === keyA) return requestA.promise;
      return ops.length === 2 ? requestB.promise : pendingAtPin.promise;
    },
    onEngineJump: async (key, laneId) => {
      ops.push(["jump", key, laneId]);
    },
  });
  try {
    await t.press("2");
    await t.press("enter");
    expect(ops).toEqual([["detail", keyA, scope]]);
    await t.press("escape");
    await t.press("j");
    expect(selectedRow(t.frame())).toContain("4202");
    await t.press("enter");
    await openTerminal(t);
    expect(ops).toEqual([
      ["detail", keyA, scope],
      ["detail", keyB, scope],
    ]);
    const unread = project({
      ...s,
      time: 1500,
      system: { ...s.system, host: "process-read-timeout" },
      procs: [],
      processRead: "unknown",
      terminalRows: undefined,
    });
    expect(agentRows(unread).some((lane) => lane.engine)).toBe(false);
    await t.update(unread);
    expect(t.frame()).toContain("process-read-timeout");
    expect(t.frame()).toContain("Reading the terminal");
    expect(selectedRow(t.frame())).toContain("Terminal");
    expect(ops).toHaveLength(2);
    await act(async () =>
      requestA.resolve({
        kind: "proved",
        name: "Old row name",
        lines: ["LATE SCREEN A"],
      }),
    );
    await t.ui.renderOnce();
    expect(t.frame()).not.toContain("Old row name");
    expect(t.frame()).not.toContain("LATE SCREEN A");
    await act(async () =>
      requestB.resolve({
        kind: "proved",
        name: "B worker",
        lines: ["LIVE SCREEN B"],
      }),
    );
    await t.ui.renderOnce();
    expect(t.frame()).toContain("B worker");
    expect(t.frame()).toContain("LIVE SCREEN B");
    await t.press("j");
    await t.press("enter");
    expect(ops).toEqual([
      ["detail", keyA, scope],
      ["detail", keyB, scope],
      ["jump", keyB, scope],
    ]);

    await t.update({ ...s, time: 2000 });
    expect(ops).toHaveLength(3);
    await t.press("p");
    expect(t.frame()).toContain("◆");
    expect(t.frame()).not.toContain("B worker");
    expect(t.frame()).not.toContain("LIVE SCREEN B");
    expect(t.frame()).not.toContain("Go to terminal");
    await t.press("p");
    expect(ops[3]).toEqual(["detail", keyB, scope]);
    await t.press("p");
    await act(async () =>
      pendingAtPin.resolve({
        kind: "proved",
        name: "Late pin name",
        lines: ["LATE SCREEN B"],
      }),
    );
    await t.ui.renderOnce();
    expect(t.frame()).not.toContain("Late pin name");
    expect(t.frame()).not.toContain("LATE SCREEN B");
    await t.press("enter");
    expect(ops).toHaveLength(4);
  } finally {
    await t.close();
  }
});

test("a process that reuses the PID and terminal key receives only its own live reply", async () => {
  const s = sharedSnapshot();
  const old = Promise.withResolvers<EngineDetail>();
  const current = Promise.withResolvers<EngineDetail>();
  let reads = 0;
  const t = await mount(s, defaults(), viewport, {
    onEngineDetail: () => (++reads === 1 ? old.promise : current.promise),
  });
  try {
    await t.press("2");
    await t.press("enter");
    await openTerminal(t);
    expect(reads).toBe(1);
    await t.update(
      project({
        ...s,
        time: 2000,
        procs: s.procs.map((proc) =>
          proc.pid === 4201 ? { ...proc, start: 200 } : proc,
        ),
      }),
    );
    expect(reads).toBe(2);
    await act(async () =>
      current.resolve({
        kind: "proved",
        name: "Current process",
        lines: ["CURRENT PROCESS SCREEN"],
      }),
    );
    await act(async () =>
      old.resolve({
        kind: "proved",
        name: "Old process",
        lines: ["OLD PROCESS SCREEN"],
      }),
    );
    await t.ui.renderOnce();
    expect(t.frame()).toContain("Current process");
    expect(t.frame()).toContain("CURRENT PROCESS SCREEN");
    expect(t.frame()).not.toContain("Old process");
    expect(t.frame()).not.toContain("OLD PROCESS SCREEN");
  } finally {
    await t.close();
  }
});

test.each([80, 62])(
  "Agents keeps State visible and Terminal in horizontal reach at %i columns",
  async (width) => {
    const s = sharedSnapshot();
    s.lanes = s.lanes.map((lane) => ({ ...lane, unconfined: true }));
    const c = defaults();
    const t = await mount(s, c, { width, height: 36 });
    try {
      await t.press("2");
      if (width === 80) {
        expect(t.frame()).toMatch(/PID\s+.*State/);
        expect(selectedRow(t.frame())).toContain(address);
        expect(selectedRow(t.frame())).toContain("Error");
      }
      await t.press(c.keys.details);
      expect(t.frame()).toMatch(/PID\s+.*State/);
      const row = selectedRow(t.frame());
      expect(row).toContain("4201");
      expect(row).toContain("Error");
      const terminalCell = /Error[^\n]*t89d/;
      for (
        let step = 0;
        step < width && !t.frame().includes("Terminal");
        step++
      )
        await t.press("right");
      await t.settle();
      expect(t.frame()).toContain("Terminal");
      expect(t.frame()).toMatch(terminalCell);
      await t.press("enter");
      expect(t.frame()).toContain(address);
    } finally {
      await t.close();
    }
  },
);

const hcResults = [
  {
    cap: engineAbsent,
    status: "missing",
  },
  {
    cap: {
      ...engineAbsent,
      failure: "incomplete",
      detail: "No Herdr core is running",
    },
    status: "not available",
  },
  {
    cap: {
      ...engineAbsent,
      failure: "incomplete",
      detail: "No Herdr terminal has been read yet",
    },
    status: "not available",
  },
  {
    cap: {
      ...engineAbsent,
      failure: "unreadable",
      detail: "hc read t89d timed out",
    },
    status: "read failed",
  },
] satisfies Array<{ cap: Capability; status: string }>;

test.each(hcResults)(
  "Settings renders the collector capability $cap.detail",
  async ({ cap, status }) => {
    const s = sharedSnapshot();
    s.capabilities = [cap];
    const t = await mount(s, defaults(), viewport);
    try {
      await t.press("7");
      expect(selectedRow(t.frame())).toMatch(
        new RegExp(`Engine terminals \\(Herdr\\)\\s+${status}\\b`),
      );
      expect(t.frame()).toMatch(/Read from\s+hc\s/);
      expect(t.frame()).toContain(cap.detail);
      if (cap.failure === "unreadable")
        expect(t.frame()).toContain("Herdr read issue");
    } finally {
      await t.close();
    }
  },
);
