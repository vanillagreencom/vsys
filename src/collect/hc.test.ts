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

function discoveryAgent(pid: number, address: string) {
  return processSnapshot({
    pid,
    tty: pid,
    pgrp: pid,
    tpgid: pid,
    env: { HC_TERMINAL_ID: address },
  });
}

const daemon = processSnapshot({
  pid: 200,
  comm: "hc",
  command: ["/bin/hc", "serve"],
  tool: null,
});
const status = reply({ core: { id: "core-a" } });

function discoveryReply(address: string, pid: number) {
  return reply({
    address,
    name: address,
    state: "live",
    created_ms: 1,
    foreground: { pid },
    screen: "private screen fixture",
  });
}

test("every eligible Herdr candidate gets a full query while a hung peer holds one slot", async () => {
  const addresses = [..."0123456789bcdfghjkmnpqrs"].map(
    (suffix) => `t1${suffix}`,
  );
  const hungAddress = present(addresses[0], "the held candidate");
  const pids = new Map(
    addresses.map((address, index) => [address, index + 400]),
  );
  const table = {
    processRead: "complete" as const,
    procs: [
      daemon,
      ...[...pids].map(([address, pid]) => discoveryAgent(pid, address)),
      discoveryAgent(600, "t0"),
      discoveryAgent(601, "t1a"),
    ],
  };
  const hold = Promise.withResolvers<ReturnType<typeof reply>>();
  const queries: string[] = [];
  let active = 0;
  let peak = 0;
  const reader = new EngineReader(
    async (argv, timeout) => {
      if (argv[1] === "server") return status;
      expect(argv[1]).toBe("get");
      expect(timeout).toBe(250);
      const address = present(argv[3], "the command address");
      const pid = present(pids.get(address), "a valid fixture candidate");
      queries.push(address);
      active++;
      peak = Math.max(active, peak);
      try {
        return await (address === hungAddress
          ? hold.promise
          : discoveryReply(address, pid));
      } finally {
        active--;
      }
    },
    () => "/bin/hc",
    {},
    () => 0,
  );
  try {
    const first = await reader.sample(table);
    expect(first.terminals.size).toBe(0);
    expect(queries.length).toBeGreaterThan(1);
    expect(queries.length).toBeLessThan(addresses.length);
    // No result callback can start an extra job beyond the admitting pass.
    const launched = queries.length;
    await Promise.resolve();
    expect(queries.length).toBe(launched);
    const stopped = await reader.sample({
      ...table,
      procs: table.procs.slice(1),
    });
    expect(stopped.capability.failure).toBe("incomplete");
    expect(queries.length).toBe(launched);

    // A new positive pass can discover again after the stopped pass cleared
    // the cache. Hold one candidate while its peers finish independently.
    queries.length = 0;
    let reading = await reader.sample(table);
    for (let pass = 0; pass < addresses.length; pass++)
      reading = await reader.sample(table);
    expect(reading.terminals.size).toBe(addresses.length - 1);
    expect(reading.terminals.has(hungAddress)).toBe(false);
    expect(new Set(queries)).toEqual(new Set(addresses));
    expect(peak).toBeLessThanOrEqual(4);
    hold.resolve(
      discoveryReply(
        hungAddress,
        present(pids.get(hungAddress), "the held PID"),
      ),
    );
    await hold.promise;
    const complete = await reader.sample(table);
    expect(complete.terminals.size).toBe(addresses.length);
    expect(JSON.stringify([...complete.terminals])).not.toContain(
      "private screen fixture",
    );
  } finally {
    hold.resolve(reply(null));
    reader.close();
  }
});

test("Herdr discovery separates normal absence from failures and retries lost process proof", async () => {
  let now = 0;
  let foreground = 42;
  const queries: string[] = [];
  const agents = [
    discoveryAgent(40, "t1g"),
    discoveryAgent(41, "t2"),
    discoveryAgent(42, "t3"),
  ];
  const reader = new EngineReader(
    async (argv) => {
      if (argv[1] === "server") return status;
      const address = present(argv[3], "the candidate address");
      queries.push(address);
      if (address === "t1g")
        return { ...reply(null, 3), error: '{"error":{"kind":"not_found"}}' };
      if (address === "t2")
        return { ...reply(null, 5), error: '{"error":{"kind":"unavailable"}}' };
      return discoveryReply(address, foreground);
    },
    () => "/bin/hc",
    {},
    () => now,
  );
  const table = {
    processRead: "complete" as const,
    procs: [daemon, ...agents],
  };
  try {
    await reader.sample(table);
    const initial = await reader.sample(table);
    expect(initial.terminals.has("t1g")).toBe(false);
    expect(initial.errors).toEqual([
      { source: "hc get t2", message: expect.stringContaining("unavailable") },
    ]);
    expect(initial.terminals.get("t3")).toMatchObject({
      core: "core-a",
      foreground: 42,
    });
    expect((await reader.sample(table)).errors).toEqual([]);
    expect(queries).toEqual(["t1g", "t2", "t3"]);

    const saved = present(agents[2], "the initially verified agent");
    const stranger = processSnapshot({
      pid: 50,
      tty: 42,
      pgrp: 50,
      tpgid: 50,
      tool: null,
    });
    const changed = {
      ...table,
      procs: [...table.procs.slice(0, -1), { ...saved, tpgid: 50 }, stranger],
    };
    foreground = stranger.pid;
    expect((await reader.sample(changed)).terminals.has("t3")).toBe(false);
    expect((await reader.sample(changed)).terminals.has("t3")).toBe(false);
    expect((await reader.sample(changed)).errors).toEqual([]);
    expect(queries).toEqual(["t1g", "t2", "t3", "t3", "t3"]);
    now = 5000;
    await reader.sample(changed);
    await reader.sample(changed);
    expect(queries.filter((address) => address === "t2")).toHaveLength(2);
    expect(queries.filter((address) => address === "t1g")).toHaveLength(1);
  } finally {
    reader.close();
  }
});

test("closing Herdr discovery aborts its owned jobs", async () => {
  const stopped = Promise.withResolvers<void>();
  const calls: string[] = [];
  const reader = new EngineReader(
    async (argv, _ms, options) => {
      if (argv[1] === "server") return status;
      calls.push(present(argv[3], "the candidate address"));
      return new Promise((_, reject) => {
        const signal = present(options?.signal, "the metadata owner signal");
        signal.addEventListener(
          "abort",
          () => {
            stopped.resolve();
            reject(signal.reason);
          },
          { once: true },
        );
      });
    },
    () => "/bin/hc",
  );
  const table = {
    processRead: "complete" as const,
    procs: [daemon, discoveryAgent(40, "t1")],
  };
  expect((await reader.sample(table)).terminals.size).toBe(0);
  reader.close();
  await stopped.promise;
  await expect(reader.sample(table)).rejects.toHaveProperty(
    "name",
    "AbortError",
  );
  expect(calls).toEqual(["t1"]);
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
    await collector.sample();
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
    stat(f, agent, 20, agent + 10);
    await collector.sample();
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
