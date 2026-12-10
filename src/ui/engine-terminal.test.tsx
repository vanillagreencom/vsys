import { expect, test } from "bun:test";
import { act } from "react";
import { engineAbsent } from "../collect/hc";
import { defaults } from "../config/config";
import type { LaneCommand } from "../model/actions";
import { agentRows, laneProjection } from "../model/lanes";
import type {
  Capability,
  Lane,
  LaneEngineTerminal,
  Snapshot,
} from "../model/types";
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
function engineSnapshot(
  core: string,
  name: string,
  mainPid: number,
  status: LaneEngineTerminal["status"] = "ready",
  tmux?: Pick<Lane, "pane" | "address" | "server">,
): Snapshot {
  const rowKey = `hc:${core}/${address}`;
  const engine: LaneEngineTerminal = {
    core,
    address,
    status,
    ...(status === "ready"
      ? { name: terminalName, agent: { pid: mainPid, start: 100 } }
      : {}),
  };
  const lane = laneSnapshot({
    rowKey,
    name,
    mainPid,
    pids: [mainPid],
    engine,
    ...tmux,
  });
  return {
    ...emptySnapshot(),
    lanes: [lane],
    terminalRows: [{ id: lane.id, rowKey, mainPid, engine, identity: {} }],
  };
}

const viewport = { width: 100, height: 42 };
function project(s: Snapshot, twoLocal = false, name = terminalName): Snapshot {
  const terminals = new Map([
    [address, { foreground: 4201, foregroundStart: 100, core: coreA, name }],
  ]);
  if (twoLocal)
    terminals.set(secondAddress, {
      foreground: 4202,
      foregroundStart: 100,
      core: coreA,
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
  const c = { ...defaults(), sort: "name" as const, writeMode: true };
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
  const tmux = {
    pane: "%9",
    address: "review:1.1",
    server: "running" as const,
  };
  const s = engineSnapshot(coreA, "Review worker", 4201, "unverified", tmux);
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
    expect(t.frame()).toMatch(
      /could not verify that this terminal runs the agent.*tmux pane\s+review:1\.1.*TMUX PANE OUTPUT/s,
    );
    await t.press("j");
    expect(selectedRow(t.frame())).toContain(
      "moves this terminal to review:1.1",
    );
    await t.press("enter");
    expect(calls).toEqual(["capture %9", "switch %9"]);

    const partial = engineSnapshot(coreA, "Review worker", 4201, "ready", tmux);
    await t.update({
      ...partial,
      time: 2000,
      capabilities: [
        {
          id: "hc",
          available: false,
          failure: "unreadable",
          source: "hc",
          detail: "hc get t89f timed out",
        },
      ],
      errors: [{ source: "hc get t89f", message: "hc get t89f timed out" }],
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
    const s = engineSnapshot(coreB, "Docs worker", 4202, status);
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

test.each([80, 62])(
  "Agents keeps State visible and Terminal in horizontal reach at %i columns",
  async (width) => {
    const name = "release-review-terminal-pr-297";
    const s = sharedSnapshot(false, name);
    s.lanes = s.lanes.map((lane) => ({ ...lane, unconfined: true }));
    const c = defaults();
    const t = await mount(s, c, { width, height: 36 });
    try {
      await t.press("2");
      if (width === 80) {
        expect(t.frame()).toMatch(/PID\s+.*State/);
        expect(selectedRow(t.frame())).toMatch(/t89d · release[^…]*…/);
        expect(selectedRow(t.frame())).toContain("Error");
      }
      await t.press(c.keys.details);
      expect(t.frame()).toMatch(/PID\s+.*State/);
      const row = selectedRow(t.frame());
      expect(row).toContain("4201");
      expect(row).toContain("Error");
      const cutName = /Error[^\n]*t89d · release[^\n…]*…/;
      for (let step = 0; step < width && !cutName.test(t.frame()); step++)
        await t.press("right");
      await t.settle();
      expect(t.frame()).toContain("Terminal");
      expect(t.frame()).toMatch(cutName);
      await t.press("enter");
      expect(t.frame()).toContain(name);
    } finally {
      await t.close();
    }
  },
);

const hcResults = [
  {
    status: "missing",
    failure: "absent",
    detail: "hc is not on PATH",
    reason: "no hc on the path",
    loss: "Agents cannot show Herdr terminal names",
  },
  {
    status: "stopped",
    failure: "incomplete",
    detail: "No Herdr core is running",
    reason: "hc is installed but no Herdr core is running",
    loss: "Agents cannot show Herdr terminal names",
  },
  {
    status: "read failed",
    failure: "unreadable",
    detail: "hc server status timed out",
    sourceError: "hc server status",
    reason: "Herdr terminal data could not be read",
    loss: "This sample has no verified Herdr terminals",
  },
  {
    status: "partial read",
    failure: "unreadable",
    detail: "hc get t89f timed out",
    sourceError: "hc get t89f",
    reason: "some Herdr terminal data could not be read",
    loss: "Agents can still show names, read screens and jump for verified Herdr terminals",
  },
] satisfies Array<{
  status: string;
  failure: Capability["failure"];
  detail: string;
  sourceError?: string;
  reason: string;
  loss: string;
}>;

test.each(hcResults)(
  "Settings renders the Herdr result as $status",
  async ({ status, failure, detail, sourceError, reason, loss }) => {
    const s =
      status === "partial read"
        ? sharedSnapshot()
        : engineSnapshot(coreA, "Review worker", 4201, "unavailable");
    s.capabilities = [
      {
        id: "tmux",
        available: true,
        failure: null,
        source: "tmux",
        detail: "",
      },
      { id: "hc", available: false, failure, source: "hc", detail },
    ];
    if (sourceError) s.errors = [{ source: sourceError, message: detail }];
    const t = await mount(s, defaults(), viewport);
    try {
      await t.press("7");
      expect(t.frame()).toContain(capabilityLabels.tmux);
      const heading = t.frame();
      await t.press("j");
      expect(selectedRow(t.frame())).toMatch(
        new RegExp(`Engine terminals \\(Herdr\\)\\s+${status}\\b`),
      );
      if (sourceError) expect(heading).toContain("Herdr read issue");
      await t.press("enter");
      expect(t.frame()).toMatch(/Read from\s+hc\s/);
      expect(t.frame()).toContain(reason);
      expect(t.frame()).toContain(loss);
      if (sourceError) expect(t.frame()).toContain("Sources vsys cannot read");
    } finally {
      await t.close();
    }
  },
);
