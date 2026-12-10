import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { shippedAgentTools } from "../config/agent-tools";
import { agentRows, laneRowKey } from "../model/lanes";
import { fixture, processSnapshot } from "../test/fixture";
import { present } from "../test/present";
import { Collector } from "./collector";
import { EngineReader } from "./hc";
import { ProcessThread } from "./process-thread";
import { ProcessCollector, parseStat } from "./procs";

function reply(value: unknown, status = 0) {
  return { out: JSON.stringify(value), status, error: "", timedOut: false };
}

function stat(
  f: ReturnType<typeof fixture>,
  pid: number,
  tty: number,
  foreground = pid,
) {
  const fields = Array.from({ length: 22 }, () => "0");
  fields[0] = "S";
  fields[1] = "1";
  fields[2] = String(pid);
  fields[4] = String(tty);
  fields[5] = String(foreground);
  fields[17] = "1";
  fields[19] = "100";
  const raw = `${pid} (fixture) ${fields.join(" ")}`;
  f.write(join(f.config.procRoot, String(pid), "stat"), raw);
  return parseStat(raw);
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

    f.proc(4, "app.slice", {
      comm: "herdr-core",
      command: ["/bin/herdr-core", "serve"],
    });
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

test("Herdr rotates local metadata under one declining budget and leaves screens out", async () => {
  let now = 0;
  const calls: [string[], number | undefined][] = [];
  const reader = new EngineReader(
    async (argv, remaining) => {
      calls.push([argv.slice(1), remaining]);
      switch (argv[1]) {
        case "server":
          now += 30;
          return reply({ core: { id: "core-a" } });
        case "get": {
          if (remaining !== undefined && remaining < 120) {
            now += remaining;
            return { ...reply(null), timedOut: true };
          }
          now += 120;
          return reply({
            address: argv[3],
            name: "fixture",
            state: "live",
            created_ms: 1,
            foreground: { pid: 40 },
            screen: "not retained",
          });
        }
        default:
          throw new Error("Unexpected Herdr request");
      }
    },
    () => "/bin/hc",
    {},
    () => now,
  );
  const table = {
    processRead: "complete" as const,
    procs: [
      processSnapshot({
        comm: "hc",
        command: ["/bin/hc", "serve"],
        tool: null,
      }),
      processSnapshot({ env: { AGENT_RUNTIME_TERMINAL: "core-a/t1g" } }),
      processSnapshot({ env: { AGENT_RUNTIME_TERMINAL: "core-b/t4" } }),
      processSnapshot({ env: { HC_TERMINAL_ID: "t1z" } }),
      processSnapshot({ env: { HC_TERMINAL_ID: "t1a" } }),
      processSnapshot({ env: { AGENT_RUNTIME_TERMINAL: "core-a/t0" } }),
      processSnapshot({ env: { HC_TERMINAL_ID: "t2" } }),
    ],
  };
  for (const [first, second] of [
    ["t1g", "t1z"],
    ["t2", "t1g"],
    ["t1z", "t2"],
  ] as const) {
    calls.length = 0;
    const sample = await reader.sample(table);
    expect(calls).toEqual([
      [["server", "status", "--json"], 250],
      [["get", "--json", first], 220],
      [["get", "--json", second], 100],
    ]);
    expect([...sample.terminals]).toEqual([
      [first, { name: "fixture", foreground: 40, created: 1 }],
    ]);
    expect(sample.capability.failure).toBe("unreadable");
  }
});

test("Herdr capture and jump each gate on a fresh process table instead of the last sample", async () => {
  const f = fixture();
  const calls: string[] = [];
  const bin = "/bin/hc";
  const scope = "agents.slice/work.scope";
  const agent = 40;
  const daemon = 41;
  const setDaemon = (subcommand: string) =>
    f.proc(daemon, "app.slice", {
      comm: "herdr-core",
      command: ["/bin/herdr-core", subcommand],
    });
  f.group(scope, [agent]);
  f.proc(agent, scope, { env: "AGENT_RUNTIME_TERMINAL=core-a/t1g\0" });
  f.proc(process.pid, "app.slice", { comm: "vsys", command: ["/bin/vsys"] });
  stat(f, agent, 20);
  setDaemon("serve");
  let getFails = false;
  const reader = new EngineReader(
    async (argv) => {
      calls.push(argv.slice(1).join(" "));
      switch (argv[1]) {
        case "server":
          return reply({ core: { id: "core-a" } });
        case "get":
          if (getFails)
            return {
              ...reply(null, 5),
              error: JSON.stringify({
                error: {
                  kind: "unavailable",
                  message: "private command output",
                },
              }),
            };
          return reply({
            address: "t1g",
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
    { HC_TERMINAL_ID: "t1g", AGENT_RUNTIME_TERMINAL: "other-core/t1g" },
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
    const lane = present(agentRows(sample)[0], "the managed agent lane");
    expect(lane.engine).toMatchObject({ status: "ready", name: "worker" });
    const key = laneRowKey(lane);
    expect(key).toBe("hc:core-a/t1g");
    expect(sample.errors).toEqual([]);
    calls.length = 0;
    await expect(
      collector.engineAttachCommand(key, "agents.slice/other.scope"),
    ).rejects.toThrow();
    expect(calls).toEqual([]);

    calls.length = 0;
    setDaemon("hold");
    await expect(collector.captureEngine(key)).rejects.toThrow();
    expect(calls).toEqual([]);

    setDaemon("serve");
    expect(await collector.captureEngine(key)).toEqual(["fixture screen"]);
    expect(calls).toContain("read --json t1g");

    calls.length = 0;
    setDaemon("connect");
    await expect(collector.engineAttachCommand(key)).rejects.toThrow();
    expect(calls).toEqual([]);

    f.write(join(f.config.procRoot, String(daemon), "stat"), "malformed");
    await expect(collector.engineAttachCommand(key)).rejects.toThrow();
    expect(calls).toEqual([]);

    setDaemon("serve");
    expect(await collector.engineAttachCommand(key, lane.id)).toEqual([
      bin,
      "attach",
      "t1g",
    ]);
    // A blocked request belongs to the worker until its answer comes back.
    // Neither the expired capture nor a queued jump may invoke the CLI.
    calls.length = 0;
    const gate = Promise.withResolvers<boolean>();
    const slow = spyOn(source, "herdrCore").mockImplementation(
      () => gate.promise,
    );
    try {
      await expect(
        collector.captureEngine(key, lane.id),
      ).rejects.toHaveProperty("name", "TimeoutError");
      await expect(
        collector.engineAttachCommand(key, lane.id),
      ).rejects.toThrow();
      expect(slow).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([]);
    } finally {
      gate.resolve(true);
      await gate.promise;
      slow.mockRestore();
    }
    expect(await collector.captureEngine(key, lane.id)).toEqual([
      "fixture screen",
    ]);
    getFails = true;
    const failed = await collector.sample();
    expect(failed.errors).toEqual([
      { source: "hc get t1g", message: expect.stringContaining("unavailable") },
    ]);
    expect(JSON.stringify(failed.errors)).not.toContain(
      "private command output",
    );
    setDaemon("hold");
    expect((await collector.sample()).errors).toEqual([]);
  } finally {
    collector.close();
    f.cleanup();
  }
});

test("closing Herdr terminal operations ends the active query and allows no later command", async () => {
  for (const operation of ["capture", "attachCommand"] as const) {
    const closed = new AbortController();
    const started = Promise.withResolvers<void>();
    const commands: string[][] = [];
    const reader = new EngineReader(
      async (argv, _timeout, options) => {
        commands.push(argv.slice(1));
        const signal = options?.signal;
        if (!signal) throw new Error("Missing abort signal");
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          started.resolve();
        });
      },
      () => "/bin/hc",
      {},
    );
    const pending = reader[operation](
      { core: "core-a", address: "t1" },
      { pid: 40, start: 100 },
      "/unused-fixture",
      closed.signal,
      async () => true,
    );
    await started.promise;
    closed.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(commands).toEqual([["server", "status", "--json"]]);
  }
});

test("Herdr reads and jumps require current process and core proof", async () => {
  const f = fixture();
  const root = f.config.procRoot;
  const agent = 40;
  const stranger = 41;
  try {
    const active = stat(f, agent, 20);
    stat(f, stranger, 21);
    stat(f, process.pid, 22);
    const target = { core: "core-a", address: "t1" };
    const closed = new AbortController().signal;
    const commands: string[] = [];
    let currentCore = target.core;
    let foreground = agent;
    let replaceForegroundOnRead = false;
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
          if (replaceForegroundOnRead) stat(f, agent, 20, stranger);
          return reply({ text: "fixture\u001b[31m screen\u001b[0m\n" });
        default:
          throw new Error("Unexpected Herdr request");
      }
    };
    const reader = new EngineReader(query, () => "/bin/hc", {});
    const running = async () => true;
    expect(await reader.capture(target, active, root, closed, running)).toEqual(
      ["fixture screen"],
    );
    expect(
      await reader.attachCommand(target, active, root, closed, running),
    ).toEqual(["/bin/hc", "attach", "t1"]);
    commands.length = 0;
    stat(f, agent, 20, stranger);
    await expect(
      reader.capture(target, active, root, closed, running),
    ).rejects.toThrow();
    await expect(
      reader.attachCommand(target, active, root, closed, running),
    ).rejects.toThrow();
    expect(commands).not.toContain("read --json t1");
    stat(f, agent, 20);
    replaceForegroundOnRead = true;
    await expect(
      reader.capture(target, active, root, closed, running),
    ).rejects.toThrow();
    expect(commands).toContain("read --json t1");
    replaceForegroundOnRead = false;
    stat(f, agent, 20);

    foreground = agent;
    await expect(
      reader.attachCommand(
        target,
        { ...active, start: active.start + 1 },
        root,
        closed,
        running,
      ),
    ).rejects.toThrow();
    const own = new EngineReader(query, () => "/bin/hc", {
      AGENT_RUNTIME_TERMINAL: "core-a/t1",
    });
    commands.length = 0;
    await expect(
      own.capture(target, active, root, closed, running),
    ).rejects.toThrow();
    expect(commands).toEqual(["server status --json"]);
    currentCore = "core-b";
    commands.length = 0;
    await expect(
      reader.attachCommand(target, active, root, closed, running),
    ).rejects.toThrow();
    expect(commands).toEqual(["server status --json"]);
  } finally {
    f.cleanup();
  }
});
