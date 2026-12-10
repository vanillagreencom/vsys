import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { shippedAgentTools } from "../config/agent-tools";
import { laneRowKey } from "../model/lanes";
import { fixture, processSnapshot } from "../test/fixture";
import { present } from "../test/present";
import { Collector } from "./collector";
import { EngineReader } from "./hc";
import { ProcessThread } from "./process-thread";
import { ProcessCollector, parseStat } from "./procs";

function reply(value: unknown, status = 0) {
  return { out: JSON.stringify(value), status, error: "", timedOut: false };
}

test("the Herdr capability follows installation, a stopped core, a failed read and recovery", async () => {
  const f = fixture();
  const source = new ProcessCollector(f.config, 100, 4096);
  const table = () => source.read({ time: 0, uptime: 1000, groups: [] });
  let program: string | null = null;
  let response = reply({ core: { id: "core-a" } });
  const calls: string[][] = [];
  const reader = new EngineReader(
    async (argv) => {
      calls.push(argv);
      return response;
    },
    () => program,
  );
  const executable = "/bin/hc";
  try {
    f.proc(1, "app.slice", { comm: "hc", command: [executable, "hold"] });
    f.proc(2, "app.slice", {
      comm: "hc",
      command: [executable, "connect", "serve"],
    });
    f.proc(3, "app.slice", { comm: "shell", command: [executable, "serve"] });
    expect((await reader.sample(table())).capability.failure).toBe("absent");
    program = executable;
    expect((await reader.sample(table())).capability.failure).toBe(
      "incomplete",
    );
    f.write(join(f.config.procRoot, "4", "stat"), "malformed");
    expect((await reader.sample(table())).capability.failure).toBe(
      "unreadable",
    );
    expect(calls).toEqual([]);

    f.proc(4, "app.slice", { comm: "hc", command: [executable, "serve"] });
    response = reply({ error: { kind: "unavailable" } }, 5);
    expect((await reader.sample(table())).capability.failure).toBe(
      "unreadable",
    );
    response = reply({ core: { id: "core-a" } });
    expect((await reader.sample(table())).capability.available).toBe(true);
    f.proc(4, "app.slice", { comm: "hc", command: [executable, "hold"] });
    expect((await reader.sample(table())).capability.failure).toBe(
      "incomplete",
    );
    expect(calls).toEqual([
      [executable, "server", "status", "--json"],
      [executable, "server", "status", "--json"],
    ]);
  } finally {
    f.cleanup();
  }
});

test("one Herdr sample spends one budget on local candidates and leaves screens out", async () => {
  let now = 0;
  const calls: string[][] = [];
  const reader = new EngineReader(
    async (argv) => {
      calls.push(argv.slice(1));
      switch (argv[1]) {
        case "server":
          return reply({ core: { id: "core-a" } });
        case "ls":
          return reply({
            terminals: [
              { address: "t1" },
              { address: "t2" },
              { address: "remote/t3" },
            ],
          });
        case "get":
          now = 1000; // The next candidate must not receive another timeout.
          return reply({
            address: "t1",
            name: "fixture",
            state: "live",
            created_ms: 1,
            foreground: { pid: 40 },
            screen: "not retained",
          });
        default:
          throw new Error("Unexpected Herdr request");
      }
    },
    () => "/bin/hc",
    {},
    () => now,
  );
  const sample = await reader.sample({
    processRead: "complete",
    procs: [
      processSnapshot({
        comm: "hc",
        command: ["/bin/hc", "serve"],
        tool: null,
      }),
      processSnapshot({ env: { AGENT_RUNTIME_TERMINAL: "core-a/t1" } }),
      processSnapshot({ env: { AGENT_RUNTIME_TERMINAL: "core-b/t4" } }),
      processSnapshot({ env: { HC_TERMINAL_ID: "t3" } }),
      processSnapshot({ env: { HC_TERMINAL_ID: "t2" } }),
    ],
  });
  expect(calls).toEqual([
    ["server", "status", "--json"],
    ["ls", "--json"],
    ["get", "--json", "t1"],
  ]);
  expect([...sample.terminals]).toEqual([
    ["t1", { name: "fixture", foreground: 40, created: 1 }],
  ]);
  expect(sample.capability.failure).toBe("unreadable");
});

test("Herdr capture and jump each gate on a fresh process table instead of the last sample", async () => {
  const f = fixture();
  const calls: string[] = [];
  const bin = "/bin/hc";
  const scope = "agents.slice/work.scope";
  const agent = 40;
  const daemon = 41;
  const setDaemon = (subcommand: string) =>
    f.proc(daemon, "app.slice", { comm: "hc", command: [bin, subcommand] });
  f.group(scope, [agent]);
  f.proc(agent, scope, { env: "AGENT_RUNTIME_TERMINAL=core-a/t1\0" });
  f.proc(process.pid, "app.slice", { comm: "vsys", command: ["/bin/vsys"] });
  setDaemon("serve");
  const reader = new EngineReader(
    async (argv) => {
      calls.push(argv.slice(1).join(" "));
      switch (argv[1]) {
        case "server":
          return reply({ core: { id: "core-a" } });
        case "ls":
          return reply({ terminals: [{ address: "t1" }] });
        case "get":
          return reply({
            address: "t1",
            state: "live",
            created_ms: 40,
            foreground: { pid: agent },
            name: "worker",
            screen: "metadata must not supply the screen",
          });
        case "read":
          return reply({ text: "fixture screen" });
        default:
          throw new Error("Unexpected Herdr request");
      }
    },
    () => bin,
    {},
  );
  const source = new ProcessThread(f.config, 100, 4096, shippedAgentTools);
  const collector = new Collector(
    f.config,
    100,
    4096,
    false,
    undefined,
    undefined,
    source,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    reader,
  );
  try {
    const sample = await collector.sample();
    const lane = present(sample.lanes[0], "the managed agent lane");
    expect(lane.engine).toMatchObject({ status: "ready", name: "worker" });
    const key = laneRowKey(lane);

    calls.length = 0;
    setDaemon("hold");
    await expect(collector.captureEngine(key)).rejects.toThrow();
    expect(calls).toEqual([]);

    setDaemon("serve");
    expect(await collector.captureEngine(key)).toEqual(["fixture screen"]);
    expect(calls).toContain("read --json t1");

    calls.length = 0;
    setDaemon("connect");
    await expect(collector.engineAttachCommand(key)).rejects.toThrow();
    expect(calls).toEqual([]);

    f.write(join(f.config.procRoot, String(daemon), "stat"), "malformed");
    await expect(collector.engineAttachCommand(key)).rejects.toThrow();
    expect(calls).toEqual([]);

    setDaemon("serve");
    expect(await collector.engineAttachCommand(key)).toEqual([
      bin,
      "attach",
      "t1",
    ]);
  } finally {
    collector.close();
    f.cleanup();
  }
});

test("Herdr reads and jumps require current process and core proof", async () => {
  const agent = Bun.spawn(["sleep", "30"], { stdin: "ignore" });
  const stranger = Bun.spawn(["sleep", "30"], { stdin: "ignore" });
  try {
    const active = parseStat(await readFile(`/proc/${agent.pid}/stat`, "utf8"));
    const target = { core: "core-a", address: "t1" };
    const closed = new AbortController().signal;
    const commands: string[] = [];
    let currentCore = target.core;
    let foreground = agent.pid;
    const query = async (argv: string[]) => {
      commands.push(argv.slice(1).join(" "));
      switch (argv[1]) {
        case "server":
          return reply({ core: { id: currentCore } });
        case "get":
          return reply({
            address: "t1",
            state: "live",
            created_ms: 40,
            foreground: { pid: foreground },
            screen: "not the capture method",
          });
        case "read":
          return reply({ text: "fixture\u001b[31m screen\u001b[0m\n" });
        default:
          throw new Error("Unexpected Herdr request");
      }
    };
    const reader = new EngineReader(query, () => "/bin/hc", {});
    const running = async () => true;
    expect(
      await reader.capture(target, active, "/proc", closed, running),
    ).toEqual(["fixture screen"]);
    expect(
      await reader.attachCommand(target, active, "/proc", closed, running),
    ).toEqual(["/bin/hc", "attach", "t1"]);
    commands.length = 0;
    foreground = stranger.pid;
    await expect(
      reader.capture(target, active, "/proc", closed, running),
    ).rejects.toThrow();
    await expect(
      reader.attachCommand(target, active, "/proc", closed, running),
    ).rejects.toThrow();
    expect(commands).not.toContain("read --json t1");

    foreground = agent.pid;
    await expect(
      reader.attachCommand(
        target,
        { ...active, start: active.start + 1 },
        "/proc",
        closed,
        running,
      ),
    ).rejects.toThrow();
    const own = new EngineReader(query, () => "/bin/hc", {
      HC_TERMINAL_ID: "t1",
    });
    commands.length = 0;
    await expect(
      own.capture(target, active, "/proc", closed, running),
    ).rejects.toThrow();
    expect(commands).toEqual(["server status --json"]);
    currentCore = "core-b";
    commands.length = 0;
    await expect(
      reader.attachCommand(target, active, "/proc", closed, running),
    ).rejects.toThrow();
    expect(commands).toEqual(["server status --json"]);
  } finally {
    agent.kill();
    stranger.kill();
    await Promise.all([agent.exited, stranger.exited]);
  }
});
