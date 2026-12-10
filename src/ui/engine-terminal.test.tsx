import { expect, test } from "bun:test";
import { act } from "react";
import { engineAbsent } from "../collect/hc";
import { defaults } from "../config/config";
import type { LaneCommand } from "../model/actions";
import { agentRows, laneProjection } from "../model/lanes";
import type { Capability, LaneEngineTerminal, Snapshot } from "../model/types";
import {
  emptySnapshot,
  groupSnapshot,
  laneSnapshot,
  processSnapshot,
} from "../test/fixture";
import { mount, selectedRow } from "../test/harness";
import { present } from "../test/present";
import { findLanes } from "./agents";
import { capabilityLabels } from "./settings";

const address = "t89d";
const coreA = "fixture-core-a";
const coreB = "fixture-core-b";
const keyA = `hc:${coreA}/${address}`;
const secondAddress = "t89f";
const secondKey = `hc:${coreA}/${secondAddress}`;
const scope = "agents.slice/a.scope";
const terminalName = "Review build";
const engineLane = (
  core: string,
  name: string,
  mainPid: number,
  status: LaneEngineTerminal["status"] = "ready",
) =>
  laneSnapshot({
    id: "shared.scope",
    rowKey: `hc:${core}/${address}`,
    name,
    mainPid,
    engine: {
      core,
      address,
      status,
      ...(status === "ready" ? { name: terminalName } : {}),
    },
  });

const viewport = { width: 100, height: 42 };
function project(s: Snapshot, twoLocal = false, name = terminalName): Snapshot {
  const terminals = new Map([
    [address, { foreground: 4201, created: 100, name }],
  ]);
  if (twoLocal)
    terminals.set(secondAddress, {
      foreground: 4202,
      created: 100,
      name: "Docs terminal",
    });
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
      {
        ...engineAbsent,
        core: coreA,
        ownTty: 0,
        terminals,
      },
    ),
  };
}
function sharedSnapshot(twoLocal = false, name = terminalName): Snapshot {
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
      env: {
        AGENT_RUNTIME_TERMINAL: twoLocal
          ? `${coreA}/${secondAddress}`
          : `${coreB}/${address}`,
      },
    }),
  ];
  return project(
    {
      ...emptySnapshot(),
      groups: [groupSnapshot({ pids: procs.map(({ pid }) => pid) })],
      procs,
    },
    twoLocal,
    name,
  );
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
  const c = { ...defaults(), writeMode: true };
  expect(s.lanes.map(({ id, pids }) => [id, pids])).toEqual([
    [scope, [4201, 4202]],
  ]);
  expect(
    findLanes(agentRows(s), address, c).map(({ mainPid }) => mainPid),
  ).toEqual([4201, 4202]);
  expect(
    findLanes(agentRows(s), terminalName.toUpperCase(), c).map(
      ({ mainPid }) => mainPid,
    ),
  ).toEqual([4201]);
  const actions: LaneCommand[] = [];
  const t = await mount(s, c, viewport, {
    onAction: async (command) => {
      actions.push(command);
    },
  });
  try {
    await t.press("2");
    const lines = t.frame().split("\n");
    const named = present(
      lines.find((line) => line.includes("4201")),
      "first row",
    );
    const unnamed = present(
      lines.find((line) => line.includes("4202")),
      "second row",
    );
    expect(named).toContain(`${address} · ${terminalName}`);
    expect(unnamed).toContain(address);
    expect(unnamed).not.toContain(terminalName);
    expect(selectedRow(t.frame())).toContain("4201");
    await t.press("j");
    await t.press(c.keys.hold);
    await t.update({
      ...s,
      time: 2000,
      agentRows: agentRows(s).map((lane) => ({
        ...lane,
        cpu: lane.mainPid === 4202 ? 51 : 25,
      })),
    });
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

test("open detail loses access when its terminal key moves to a different cgroup", async () => {
  const s = sharedSnapshot();
  const request = Promise.withResolvers<string[]>();
  const captures: [string, string][] = [];
  const t = await mount(s, defaults(), viewport, {
    onEngineCapture: (key, laneId) => {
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
    await act(async () => request.resolve(["PREVIOUS CGROUP SCREEN"]));
    await t.ui.renderOnce();
    expect(t.frame()).toContain("This agent is no longer in the sample.");
    expect(t.frame()).not.toContain("Go to terminal");
    expect(t.frame()).not.toContain("PREVIOUS CGROUP SCREEN");
    expect(captures).toEqual([[keyA, scope]]);
  } finally {
    await t.close();
  }
});

test("a tmux pane stays usable when its inherited Herdr claim cannot be verified", async () => {
  const s = emptySnapshot();
  const lane = {
    ...engineLane(coreA, "Review worker", 4201, "unverified"),
    pane: "%9",
    address: "review:1.1",
    server: "running" as const,
  };
  s.lanes = [lane];
  const calls: string[] = [];
  const t = await mount(s, defaults(), viewport, {
    onCapture: async (pane) => {
      calls.push(`capture ${pane}`);
      return ["TMUX PANE OUTPUT"];
    },
    onSwitch: async (pane) => {
      calls.push(`switch ${pane}`);
    },
    onEngineCapture: async () => {
      calls.push("Herdr capture");
      return ["HERDR TERMINAL OUTPUT"];
    },
    onEngineJump: async () => {
      calls.push("Herdr jump");
    },
  });
  try {
    await t.press("2");
    await t.press("enter");
    await openTerminal(t);
    expect(t.frame()).toContain(coreA);
    expect(t.frame()).toContain(
      "vsys could not verify that this terminal runs the agent",
    );
    expect(t.frame()).toContain("TMUX PANE OUTPUT");
    await t.press("j");
    expect(selectedRow(t.frame())).toContain(
      "moves this terminal to review:1.1",
    );
    await t.press("enter");
    expect(calls).toEqual(["capture %9", "switch %9"]);

    await t.update({
      ...s,
      time: 2000,
      lanes: [
        { ...lane, engine: engineLane(coreA, lane.name, lane.mainPid).engine },
      ],
    });
    expect(t.frame()).toContain("HERDR TERMINAL OUTPUT");
    expect(t.frame()).not.toContain("TMUX PANE OUTPUT");
    await t.press("enter");
    expect(calls).toEqual([
      "capture %9",
      "switch %9",
      "Herdr capture",
      "Herdr jump",
    ]);
  } finally {
    await t.close();
  }
});

test.each(["own", "unverified", "other-core", "unavailable"] as const)(
  "engine terminal status %s keeps identity but offers neither capture nor jump",
  async (status) => {
    const s = emptySnapshot();
    s.lanes = [engineLane(coreB, "Docs worker", 4202, status)];
    const captures: string[] = [];
    const jumps: string[] = [];
    const t = await mount(s, defaults(), viewport, {
      onEngineCapture: async (key) => {
        captures.push(key);
        return ["screen must not be requested"];
      },
      onEngineJump: async (key) => {
        jumps.push(key);
      },
    });
    try {
      await t.press("2");
      await t.press("enter");
      await openTerminal(t);
      expect(t.frame()).toContain(address);
      expect(t.frame()).toContain(coreB);
      expect(t.frame()).not.toContain("Go to terminal");
      await t.press("j");
      await t.press("enter");
      expect(captures).toEqual([]);
      expect(jumps).toEqual([]);
    } finally {
      await t.close();
    }
  },
);

test("engine capture and jump follow the open live row without showing late output after a row change or pin", async () => {
  const s = sharedSnapshot(true);
  const requestA = Promise.withResolvers<string[]>();
  const requestB = Promise.withResolvers<string[]>();
  const pendingAtPin = Promise.withResolvers<string[]>();
  const ops: [string, string, string][] = [];
  const t = await mount(s, defaults(), viewport, {
    onEngineCapture: (key, laneId) => {
      ops.push(["capture", key, laneId]);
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
    expect(ops).toEqual([]);
    await openTerminal(t);
    expect(ops).toEqual([["capture", keyA, scope]]);
    await t.press("escape");
    await t.press("j");
    expect(selectedRow(t.frame())).toContain("4202");
    await t.press("enter");
    await openTerminal(t);
    expect(ops).toEqual([
      ["capture", keyA, scope],
      ["capture", secondKey, scope],
    ]);
    await t.update({ ...s, time: 1500 });
    expect(ops).toHaveLength(2);
    await act(async () => requestA.resolve(["LATE SCREEN A"]));
    await t.ui.renderOnce();
    expect(t.frame()).not.toContain("LATE SCREEN A");
    await act(async () => requestB.resolve(["LIVE SCREEN B"]));
    await t.ui.renderOnce();
    expect(t.frame()).toContain("LIVE SCREEN B");
    await t.press("j");
    await t.press("enter");
    expect(ops[2]).toEqual(["jump", secondKey, scope]);

    await t.update({ ...s, time: 2000 });
    expect(ops[3]).toEqual(["capture", secondKey, scope]);
    await t.press("p");
    expect(t.frame()).toContain("◆");
    expect(t.frame()).not.toContain("LIVE SCREEN B");
    expect(t.frame()).not.toContain("Go to terminal");
    await act(async () => pendingAtPin.resolve(["LATE SCREEN B"]));
    await t.ui.renderOnce();
    expect(t.frame()).not.toContain("LATE SCREEN B");
    await t.press("enter");
    expect(ops).toHaveLength(4);
  } finally {
    await t.close();
  }
});

test("Agents reserves PID and State at 80 columns when a terminal name is long", async () => {
  const name = "release-review-terminal-pr-297";
  const s = sharedSnapshot(false, name);
  s.agentRows = agentRows(s).map((lane) => ({ ...lane, unconfined: true }));
  const c = defaults();
  const t = await mount(s, c, { width: 80, height: 36 });
  try {
    await t.press("2");
    for (const table of [false, true]) {
      if (table) await t.press(c.keys.details);
      expect(t.frame()).toMatch(/PID\s+.*State/);
      const row = selectedRow(t.frame());
      expect(row).toContain("4201");
      expect(row).toContain("Error");
      expect(row).toMatch(/t89d · release[^…]*…/);
    }
    await t.press("enter");
    expect(t.frame()).toContain(name);
  } finally {
    await t.close();
  }
});

const hcResults = [
  ["absent", "no hc on the path", "Agents cannot show Herdr terminal names"],
  [
    "incomplete",
    "hc is installed but no Herdr core is running",
    "Agents cannot show Herdr terminal names",
  ],
  [
    "unreadable",
    "some Herdr terminal data could not be read",
    "Agents can still show names, screens and jumps for Herdr terminals it verified",
  ],
] as const satisfies ReadonlyArray<
  readonly [Capability["failure"], string, string]
>;

test.each(hcResults)(
  "Settings renders the %s Herdr result separately from tmux",
  async (failure, reason, loss) => {
    const s = emptySnapshot();
    s.capabilities = [
      {
        id: "tmux",
        available: true,
        failure: null,
        source: "tmux",
        detail: "",
      },
      { id: "hc", available: false, failure, source: "hc", detail: "" },
    ];
    const t = await mount(s, defaults(), viewport);
    try {
      await t.press("7");
      expect(t.frame()).toContain(capabilityLabels.tmux);
      await t.press("j");
      expect(selectedRow(t.frame())).toContain(capabilityLabels.hc);
      await t.press("enter");
      expect(t.frame()).toMatch(/Read from\s+hc\s/);
      expect(t.frame()).toContain(reason);
      expect(t.frame()).toContain(loss);
    } finally {
      await t.close();
    }
  },
);
