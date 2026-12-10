import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { shippedAgentTools } from "../config/agent-tools";
import { exportedSnapshot } from "../model/export";
import { agentRows, laneRowKey } from "../model/lanes";
import { fixture } from "../test/fixture";
import { present } from "../test/present";
import { Collector } from "./collector";
import { EngineReader } from "./hc";
import { type ProcessPort, ProcessThread } from "./process-thread";
import { ProcessCollector, parseStat } from "./procs";
import { workerFile } from "./worker-file";

function reply(value: unknown) {
  return { out: JSON.stringify(value), status: 0, error: "", timedOut: false };
}

function refusal(status: number, kind: string) {
  return {
    out: "",
    status,
    error: JSON.stringify({
      error: { kind, message: "private command output" },
    }),
    timedOut: false,
  };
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

const status = reply({ core: { id: "core-a" } });
function terminal(address: string, pid: number, created = 40) {
  return reply({
    address,
    state: "live",
    created_ms: created,
    foreground: { pid },
    name: "worker",
    screen: "exact",
  });
}

function herdrCollector(
  f: ReturnType<typeof fixture>,
  reader: EngineReader,
  start?: () => ProcessPort,
) {
  const source = new ProcessThread(
    f.config,
    100,
    4096,
    shippedAgentTools,
    start,
  );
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
  return { source, collector };
}

test("the passive Herdr capability reads PATH and processes without calling hc", () => {
  const f = fixture();
  const source = new ProcessCollector(f.config, 100, 4096);
  const table = () => source.read({ time: 0, uptime: 1000, groups: [] });
  let program: string | null = null;
  const calls: string[][] = [];
  const reader = new EngineReader(
    async (argv) => {
      calls.push(argv);
      return status;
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
    expect(reader.capability(table()).failure).toBe("absent");
    program = executable;
    expect(reader.capability(table()).failure).toBe("incomplete");
    f.write(join(f.config.procRoot, "4", "stat"), "malformed");
    expect(reader.capability(table()).failure).toBe("unreadable");
    f.proc(4, "app.slice", {
      comm: "herdr-core",
      command: ["/bin/herdr-core", "serve"],
    });
    expect(reader.capability(table()).available).toBe(false);
    expect(calls).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test("Herdr detail and jump use fresh process gates and keep the last read failure visible", async () => {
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
  let response = refusal(3, "not_found");
  let installed = false;
  let duringRead: (() => Promise<void>) | undefined;
  const reader = new EngineReader(
    async (argv) => {
      calls.push(argv.slice(1).join(" "));
      switch (argv[1]) {
        case "server":
          return status;
        case "get":
          return response;
        case "read":
          await duringRead?.();
          return reply({ text: "fixture screen" });
        default:
          throw new Error("Unexpected Herdr request");
      }
    },
    () => (installed ? bin : null),
    { HC_TERMINAL_ID: "t1g", AGENT_RUNTIME_TERMINAL: "other-core/t1g" },
  );
  const { source, collector } = herdrCollector(f, reader);
  const capability = async () =>
    present(
      (await collector.sample()).capabilities.find((cap) => cap.id === "hc"),
      "Herdr capability",
    );
  try {
    expect((await capability()).failure).toBe("absent");
    expect(calls).toEqual([]);
    installed = true;
    const sample = await collector.sample();
    const lane = present(agentRows(sample)[0], "the managed agent lane");
    const key = laneRowKey(lane);
    expect(key).toBe("hc:core-a/t1g");
    expect(lane.engine).toEqual({ core: "core-a", address: "t1g" });
    expect(exportedSnapshot(sample).terminalRows?.[0]?.engine).toEqual(
      lane.engine,
    );
    expect(calls).toEqual([]);
    await expect(
      collector.engineAttachCommand(key, "agents.slice/other.scope"),
    ).rejects.toThrow();
    expect(calls).toEqual([]);

    expect(await collector.readEngineDetail(key, lane.id)).toEqual({
      kind: "identity",
      reason: expect.any(String),
    });
    expect(calls).toEqual(["server status --json", "get --json t1g"]);
    const missing = await collector.sample();
    expect(missing.terminalRows).toEqual(sample.terminalRows);
    expect(missing.errors).toEqual([]);
    expect(missing.capabilities.find((cap) => cap.id === "hc")?.available).toBe(
      true,
    );

    calls.length = 0;
    setDaemon("hold");
    expect(await collector.readEngineDetail(key)).toHaveProperty(
      "kind",
      "identity",
    );
    expect(calls).toEqual([]);

    setDaemon("serve");
    response = terminal("t1g", agent);
    expect(await collector.readEngineDetail(key)).toEqual({
      kind: "proved",
      name: "worker",
      lines: ["fixture screen"],
    });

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

    // A timed-out caller releases neither the worker nor its queued CLI gate.
    calls.length = 0;
    const gate = Promise.withResolvers<boolean>();
    const slow = spyOn(source, "herdrCore").mockImplementation(
      () => gate.promise,
    );
    try {
      expect(await collector.readEngineDetail(key, lane.id)).toHaveProperty(
        "kind",
        "identity",
      );
      await expect(
        collector.engineAttachCommand(key, lane.id),
      ).rejects.toHaveProperty("name", "TimeoutError");
      expect(slow).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([]);
    } finally {
      gate.resolve(true);
      await gate.promise;
      slow.mockRestore();
    }

    response = refusal(5, "unavailable");
    const failure = await collector.readEngineDetail(key, lane.id);
    expect(failure).toHaveProperty("kind", "identity");
    const failed = await capability();
    expect(failed).toMatchObject({ failure: "unreadable", available: false });
    expect(failed.detail).not.toContain("private command output");
    calls.length = 0;
    expect(await capability()).toEqual(failed);
    expect(calls).toEqual([]);

    setDaemon("hold");
    expect((await capability()).failure).toBe("incomplete");
    setDaemon("serve");
    expect(await capability()).toEqual(failed);
    expect(calls).toEqual([]);

    response = terminal("t1g", agent);
    expect(await collector.readEngineDetail(key, lane.id)).toHaveProperty(
      "kind",
      "proved",
    );
    expect((await capability()).available).toBe(true);
    const printed = JSON.stringify(exportedSnapshot(await collector.sample()));
    expect(printed).not.toContain("fixture screen");
    expect(printed).not.toContain('"name":"worker"');

    let movedScope: string | undefined;
    duringRead = async () => {
      f.group(scope, []);
      f.write(
        join(f.config.procRoot, String(agent), "cgroup"),
        "0::/app.slice\n",
      );
      movedScope = (await collector.sample()).terminalRows?.find(
        (row) => row.rowKey === key,
      )?.id;
    };
    expect(await collector.readEngineDetail(key, lane.id)).toHaveProperty(
      "kind",
      "identity",
    );
    expect(movedScope).toBe("/app.slice");
  } finally {
    collector.close();
    f.cleanup();
  }
});

test.each([
  { state: "without a competing sample", overlap: "none" },
  { state: "after a timed-out sample publishes", overlap: "timeout" },
  {
    state: "with a changed tty after a timed-out sample publishes",
    overlap: "changed-tty",
  },
])(
  "switching Herdr details requires fresh screen and jump proof $state",
  async ({ overlap }) => {
    const f = fixture();
    const first = { pid: 40, scope: "agents.slice/first.scope", address: "t1" };
    const next = { pid: 41, scope: "agents.slice/next.scope", address: "t2" };
    const bin = "/bin/hc";
    const lookups: string[] = [];
    const reader = new EngineReader(
      async (argv) => {
        if (argv[1] === "server") return status;
        if (argv[3] === next.address) {
          if (argv[1] === "get") {
            lookups.push(argv[3]);
            return terminal(next.address, next.pid);
          }
          if (argv[1] === "read") return reply({ text: "next agent screen" });
        }
        throw new Error("Unexpected Herdr request");
      },
      () => bin,
      {},
    );
    let port: ProcessPort | undefined;
    const { collector } = herdrCollector(f, reader, () => {
      port = new Worker(workerFile("process-worker"), {
        ref: false,
      }) as Bun.Worker;
      return port;
    });
    const pending: Promise<unknown>[] = [];
    const setDaemon = (command: string) =>
      f.proc(42, "app.slice", {
        comm: "herdr-core",
        command: ["/bin/herdr-core", command],
      });
    try {
      for (const agent of [first, next]) {
        f.group(agent.scope, [agent.pid]);
        f.proc(agent.pid, agent.scope, {
          env: `AGENT_RUNTIME_TERMINAL=core-a/${agent.address}\0`,
        });
        stat(f, agent.pid, agent.pid);
      }
      setDaemon("serve");
      f.proc(process.pid, "app.slice", {
        comm: "vsys",
        command: ["/bin/vsys"],
      });
      const { terminalRows } = await collector.sample();
      const firstRow = present(
        terminalRows?.find((row) => row.engine.address === first.address),
        "first Herdr terminal",
      );
      const nextRow = present(
        terminalRows?.find((row) => row.engine.address === next.address),
        "next Herdr terminal",
      );

      const worker = present(port, "process worker");
      const sent = spyOn(worker, "postMessage");
      const receive = present(
        worker.onmessage ?? undefined,
        "worker reply handler",
      );
      const firstReply = Promise.withResolvers<() => void>();
      worker.onmessage = (event) => {
        worker.onmessage = receive;
        firstReply.resolve(() => receive(event));
      };
      setDaemon("hold");
      const previous = collector.readEngineDetail(firstRow.rowKey, firstRow.id);
      pending.push(previous);
      const releaseFirst = await firstReply.promise;
      setDaemon("serve");

      let sample: ReturnType<Collector["sample"]> | undefined;
      let expireSample: (() => void) | undefined;
      if (overlap !== "none") {
        const timers = spyOn(globalThis, "setTimeout");
        try {
          sample = collector.sample();
          pending.push(sample);
          const [expire] = present(timers.mock.calls[0], "sample deadline");
          expireSample = () => expire();
        } finally {
          timers.mockRestore();
        }
      }
      const switched = collector.readEngineDetail(nextRow.rowKey, nextRow.id);
      const jump = Promise.allSettled([
        collector.engineAttachCommand(nextRow.rowKey, nextRow.id),
      ]);
      pending.push(switched, jump);
      if (sample && expireSample) {
        expireSample();
        const unread = await sample;
        expect(unread.processRead).toBe("unknown");
        expect(unread.procs).toEqual([]);
        expect(unread.terminalRows).toBeUndefined();
      }
      expect(sent.mock.calls.map(([message]) => message.kind)).toEqual([
        "herdr-core",
      ]);
      if (overlap === "changed-tty") stat(f, next.pid, 0);
      releaseFirst();

      const [earlierDetail, nextDetail, [nextJump]] = await Promise.all([
        previous,
        switched,
        jump,
      ]);
      expect(earlierDetail).toHaveProperty("kind", "identity");
      if (overlap === "changed-tty") {
        expect(nextDetail).toHaveProperty("kind", "identity");
        expect(nextJump).toEqual({
          status: "rejected",
          reason: expect.any(Error),
        });
        expect(lookups).toEqual([next.address, next.address]);
      } else {
        expect(nextDetail).toEqual({
          kind: "proved",
          name: "worker",
          lines: ["next agent screen"],
        });
        expect(nextJump).toEqual({
          status: "fulfilled",
          value: [bin, "attach", next.address],
        });
      }
      expect(sent.mock.calls.map(([message]) => message.kind)).toEqual(
        overlap === "none"
          ? ["herdr-core", "herdr-core", "herdr-core"]
          : ["herdr-core", "collect", "herdr-core", "herdr-core"],
      );

      if (overlap === "timeout") {
        // The tty still matches, but this readable sample drops the agent claim.
        f.proc(next.pid, next.scope, { command: ["/bin/sleep"] });
        stat(f, next.pid, next.pid);
        const readable = await collector.sample();
        expect(readable.processRead).toBe("complete");
        expect(readable.terminalRows?.map((row) => row.rowKey)).toEqual([
          firstRow.rowKey,
        ]);
        await expect(
          collector.engineAttachCommand(nextRow.rowKey, nextRow.id),
        ).rejects.toThrow();
        expect(
          await collector.readEngineDetail(nextRow.rowKey, nextRow.id),
        ).toHaveProperty("kind", "identity");
      }
    } finally {
      collector.close();
      await Promise.allSettled(pending);
      f.cleanup();
    }
  },
);

test("closing Herdr terminal operations aborts the active query without returning a detail result", async () => {
  for (const operation of ["detail", "attachCommand"] as const) {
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
    const pending = reader[operation]({
      target: { core: "core-a", address: "t1" },
      agent: { pid: 40, start: 100 },
      procRoot: "/unused-fixture",
      closed: closed.signal,
      readCore: async () => true,
    });
    await started.promise;
    closed.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(commands).toEqual([["server", "status", "--json"]]);
  }
});

test("Herdr detail and jump require the agent's current process, foreground, core and tty", async () => {
  const f = fixture();
  const agent = 40;
  const stranger = 41;
  try {
    const active = stat(f, agent, 20);
    stat(f, stranger, 21);
    stat(f, process.pid, 22);
    const target = { core: "core-a", address: "t1" };
    const request = {
      target,
      agent: active,
      procRoot: f.config.procRoot,
      closed: new AbortController().signal,
      readCore: async () => true,
    };
    const commands: string[] = [];
    let currentCore = target.core;
    let onRead = () => {};
    let created = 40;
    const query = async (argv: string[]) => {
      commands.push(argv.slice(1).join(" "));
      switch (argv[1]) {
        case "server":
          return reply({ core: { id: currentCore } });
        case "get":
          return terminal("t1", agent, created);
        case "read":
          onRead();
          return reply({ text: "fixture\u001b[31m screen\u001b[0m\n" });
        default:
          throw new Error("Unexpected Herdr request");
      }
    };
    const reader = new EngineReader(query, () => "/bin/hc", {});
    expect(await reader.detail(request)).toEqual({
      kind: "proved",
      name: "worker",
      lines: ["fixture screen"],
    });
    expect(await reader.attachCommand(request)).toEqual([
      "/bin/hc",
      "attach",
      "t1",
    ]);

    for (const invalidate of [
      () => stat(f, agent, 20, stranger),
      () => stat(f, process.pid, 20),
      () => {
        currentCore = "core-b";
      },
    ]) {
      commands.length = 0;
      invalidate();
      expect(await reader.detail(request)).toHaveProperty("kind", "identity");
      await expect(reader.attachCommand(request)).rejects.toThrow();
      expect(commands).not.toContain("read --json t1");
      stat(f, agent, 20);
      stat(f, process.pid, 22);
      currentCore = target.core;
    }

    await expect(
      reader.attachCommand({
        ...request,
        agent: { ...active, start: active.start + 1 },
      }),
    ).rejects.toThrow();

    const own = new EngineReader(query, () => "/bin/hc", {
      AGENT_RUNTIME_TERMINAL: "core-a/t1",
    });
    commands.length = 0;
    expect(await own.detail(request)).toHaveProperty("kind", "identity");
    await expect(own.attachCommand(request)).rejects.toThrow();
    expect(commands).toEqual([]);

    for (const changed of [
      () => stat(f, agent, 20, stranger),
      () => ++created,
      () => {
        currentCore = "core-b";
      },
    ]) {
      onRead = changed;
      commands.length = 0;
      expect(await reader.detail(request)).toHaveProperty("kind", "identity");
      expect(commands).toContain("read --json t1");
      stat(f, agent, 20);
      currentCore = target.core;
    }
  } finally {
    f.cleanup();
  }
});
