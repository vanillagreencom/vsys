import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { processSnapshot } from "../test/fixture";
import { EngineReader } from "./hc";
import { parseStat } from "./procs";

function reply(value: unknown, status = 0) {
  return { out: JSON.stringify(value), status, error: "", timedOut: false };
}

test("the Herdr capability follows installation, a stopped core, a failed read and recovery", async () => {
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
  expect((await reader.sample([])).capability.failure).toBe("absent");
  expect(calls).toEqual([]);
  program = "/bin/hc";
  response = reply({ error: { kind: "unavailable" } }, 5);
  expect((await reader.sample([])).capability.failure).toBe("incomplete");
  response = reply({ unexpected: "data" });
  expect((await reader.sample([])).capability.failure).toBe("unreadable");
  response = reply({ core: { id: "core-a" } });
  expect((await reader.sample([])).capability.available).toBe(true);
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
  const sample = await reader.sample([
    processSnapshot({ env: { AGENT_RUNTIME_TERMINAL: "core-a/t1" } }),
    processSnapshot({ env: { AGENT_RUNTIME_TERMINAL: "core-b/t4" } }),
    processSnapshot({ env: { HC_TERMINAL_ID: "t3" } }),
    processSnapshot({ env: { HC_TERMINAL_ID: "t2" } }),
  ]);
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
    expect(await reader.capture(target, active, "/proc", closed)).toEqual([
      "fixture screen",
    ]);
    expect(await reader.attachCommand(target, active, "/proc", closed)).toEqual(
      ["/bin/hc", "attach", "t1"],
    );
    commands.length = 0;
    foreground = stranger.pid;
    await expect(
      reader.capture(target, active, "/proc", closed),
    ).rejects.toThrow();
    await expect(
      reader.attachCommand(target, active, "/proc", closed),
    ).rejects.toThrow();
    expect(commands).not.toContain("read --json t1");

    foreground = agent.pid;
    await expect(
      reader.attachCommand(
        target,
        { ...active, start: active.start + 1 },
        "/proc",
        closed,
      ),
    ).rejects.toThrow();
    const own = new EngineReader(query, () => "/bin/hc", {
      HC_TERMINAL_ID: "t1",
    });
    commands.length = 0;
    await expect(
      own.capture(target, active, "/proc", closed),
    ).rejects.toThrow();
    expect(commands).toEqual(["server status --json"]);
    currentCore = "core-b";
    commands.length = 0;
    await expect(
      reader.attachCommand(target, active, "/proc", closed),
    ).rejects.toThrow();
    expect(commands).toEqual(["server status --json"]);
  } finally {
    agent.kill();
    stranger.kill();
    await Promise.all([agent.exited, stranger.exited]);
  }
});
