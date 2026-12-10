import { expect, test } from "bun:test";
import { act } from "react";
import { defaults } from "../config/config";
import type { LaneEngineTerminal } from "../model/types";
import { emptySnapshot, laneSnapshot } from "../test/fixture";
import { mount, selectedRow } from "../test/harness";
import { present } from "../test/present";
import { findLanes } from "./agents";
import { capabilityLabels } from "./settings";

const address = "t89d";
const coreA = "fixture-core-a";
const coreB = "fixture-core-b";
const keyA = `hc:${coreA}/${address}`;
const keyB = `hc:${coreB}/${address}`;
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
type Screen = Awaited<ReturnType<typeof mount>>;
const openTerminal = async (t: Screen) => {
  await t.settle();
  await t.press("j");
  await t.press("j");
  expect(selectedRow(t.frame())).toContain("Terminal");
  await t.press("enter");
};

test("Agents keeps both engine rows and their selection when the cgroup and terminal address coincide", async () => {
  const s = emptySnapshot(1000);
  const a = engineLane(coreA, "Review worker", 4201);
  const b = engineLane(coreB, "Docs worker", 4202, "other-core");
  s.lanes = [b, a];
  const c = defaults();
  expect(findLanes(s.lanes, address, c)).toEqual([a, b]);
  expect(findLanes(s.lanes, terminalName.toUpperCase(), c)).toEqual([a]);
  const t = await mount(s, c, { width: 80, height: 36 });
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
      lanes: [
        { ...b, cpu: 51 },
        { ...a, cpu: 25 },
      ],
    });
    expect(selectedRow(t.frame())).toContain("4202");
    expect(t.frame().indexOf("4201")).toBeLessThan(t.frame().indexOf("4202"));
    await t.press(c.keys.details);
    expect(selectedRow(t.frame())).toContain(address);
    await t.press("enter");
    await openTerminal(t);
    expect(t.frame()).toContain(coreB);
    expect(t.frame()).not.toContain(coreA);
  } finally {
    await t.close();
  }
});

test("Home opens the chosen engine row in Agents, not the row with the same cgroup", async () => {
  const s = emptySnapshot();
  s.lanes = [
    engineLane(coreA, "Review worker", 4201),
    engineLane(coreB, "Docs worker", 4202),
  ];
  const c = defaults();
  const t = await mount(s, c, { width: 160, height: 42 });
  try {
    await t.press(c.keys.busiest);
    await t.press("j");
    expect(selectedRow(t.frame())).toContain("4202");
    await t.press("enter");
    await openTerminal(t);
    expect(t.frame()).toContain(coreB);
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
  const s = emptySnapshot(1000);
  s.lanes = [
    engineLane(coreA, "Review worker", 4201),
    engineLane(coreB, "Docs worker", 4202),
  ];
  const requestA = Promise.withResolvers<string[]>();
  const requestB = Promise.withResolvers<string[]>();
  const pendingAtPin = Promise.withResolvers<string[]>();
  const captures: string[] = [];
  const jumps: string[] = [];
  const t = await mount(s, defaults(), viewport, {
    onEngineCapture: (key) => {
      captures.push(key);
      if (key === keyA) return requestA.promise;
      return captures.length === 2 ? requestB.promise : pendingAtPin.promise;
    },
    onEngineJump: async (key) => {
      jumps.push(key);
    },
  });
  try {
    await t.press("2");
    await t.press("enter");
    expect(captures).toEqual([]);
    await openTerminal(t);
    expect(captures).toEqual([keyA]);
    await t.press("escape");
    await t.press("j");
    await t.press("enter");
    await openTerminal(t);
    expect(captures).toEqual([keyA, keyB]);
    await t.update({ ...s, time: 1500 });
    expect(captures).toEqual([keyA, keyB]);
    await act(async () => requestA.resolve(["LATE SCREEN A"]));
    await t.ui.renderOnce();
    expect(t.frame()).not.toContain("LATE SCREEN A");
    await act(async () => requestB.resolve(["LIVE SCREEN B"]));
    await t.ui.renderOnce();
    expect(t.frame()).toContain("LIVE SCREEN B");
    await t.press("j");
    await t.press("enter");
    expect(jumps).toEqual([keyB]);

    await t.update({ ...s, time: 2000 });
    expect(captures).toEqual([keyA, keyB, keyB]);
    await t.press("p");
    expect(t.frame()).toContain("◆");
    expect(t.frame()).not.toContain("LIVE SCREEN B");
    expect(t.frame()).not.toContain("Go to terminal");
    await act(async () => pendingAtPin.resolve(["LATE SCREEN B"]));
    await t.ui.renderOnce();
    expect(t.frame()).not.toContain("LATE SCREEN B");
    expect(captures).toEqual([keyA, keyB, keyB]);
    await t.press("enter");
    expect(jumps).toEqual([keyB]);
  } finally {
    await t.close();
  }
});

test("Settings shows an absent hc capability and its probe separately from tmux", async () => {
  const s = emptySnapshot();
  s.capabilities = [
    { id: "tmux", available: true, failure: null, source: "tmux", detail: "" },
    { id: "hc", available: false, failure: "absent", source: "hc", detail: "" },
  ];
  const t = await mount(s, defaults(), viewport);
  try {
    await t.press("7");
    expect(t.frame()).toContain(capabilityLabels.tmux);
    await t.press("j");
    expect(selectedRow(t.frame())).toContain(capabilityLabels.hc);
    await t.press("enter");
    expect(t.frame()).toMatch(/Read from\s+hc\s/);
    expect(t.frame()).toMatch(/Reason\s+\S/);
  } finally {
    await t.close();
  }
});
