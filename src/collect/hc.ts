import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { safe } from "../model/export";
import type { Capability, Proc } from "../model/types";
import { spawnText } from "./io";
import {
  isProcessParent,
  isRunningHerdrCore,
  type ProcessReading,
  parseStat,
} from "./procs";
import { paneLines } from "./tmux";

export interface TerminalIdentity {
  core: string;
  address: string;
}

const localAddress = /^t[0-9a-f]+$/;
const coreId = /^[a-zA-Z0-9_-]+$/;

/** agent-runtime's herdr_argv exports the core and HC_TERMINAL_ID together. */
export function managedTerminal(
  env: Record<string, string | undefined>,
): TerminalIdentity | undefined {
  const parts = env.AGENT_RUNTIME_TERMINAL?.split("/");
  if (parts?.length !== 2) return;
  const [core, address] = parts;
  if (core && address && coreId.test(core) && localAddress.test(address))
    return { core, address };
}

export function localTerminal(
  env: Record<string, string | undefined>,
): string | undefined {
  const address = env.HC_TERMINAL_ID;
  return address && localAddress.test(address) ? address : undefined;
}

interface TerminalMetadata {
  foreground: number;
  created: number;
  name?: string;
}

export interface EngineReading {
  capability: Capability;
  core?: string;
  own?: string;
  terminals: ReadonlyMap<string, TerminalMetadata>;
}

type Query = typeof spawnText;
type ProcessIdentity = Pick<Proc, "pid" | "ppid" | "start">;
type ReadHerdrCore = (signal: AbortSignal) => Promise<boolean>;

export const engineAbsent: EngineReading = {
  capability: {
    id: "hc",
    source: "hc",
    available: false,
    failure: "absent",
    detail: "hc is not on PATH",
  },
  terminals: new Map(),
};

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function json(text: string, operation: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // JSON.parse errors can quote the terminal's screen.
    throw new Error(`${operation} returned invalid JSON`);
  }
}

function metadata(text: string, address: string): TerminalMetadata {
  const row = object(json(text, "hc get"));
  const foreground = object(row?.foreground);
  const pid = foreground?.pid;
  const created = row?.created_ms;
  if (
    row?.address !== address ||
    typeof created !== "number" ||
    !Number.isSafeInteger(created) ||
    created < 0
  )
    throw new Error("hc get did not identify the requested terminal");
  // hc get carries a screen as well. Never retain or report that field.
  const name = [row.name, row.title, foreground?.name].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
  return {
    foreground:
      row.state === "live" &&
      typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0
        ? pid
        : 0,
    created,
    ...(name === undefined ? {} : { name: safe(name) }),
  };
}

/** Do not hand a bare address to the CLI unless that core listed it as local. */
function addresses(text: string): Set<string> {
  const rows = object(json(text, "hc ls"))?.terminals;
  if (!Array.isArray(rows)) throw new Error("hc ls returned no terminal list");
  const found = new Set<string>();
  for (const row of rows) {
    const address = object(row)?.address;
    if (typeof address !== "string")
      throw new Error("hc ls returned a terminal without an address");
    if (localAddress.test(address)) found.add(address);
  }
  return found;
}

/** Default refresh is one second; hc can use at most a quarter of it. */
const readBudgetMs = 250;

const coreStopped = "No Herdr core is running";

/** One reader and endpoint selector for samples and on-demand operations. */
export class EngineReader {
  constructor(
    private query: Query = spawnText,
    private which: (name: string) => string | null = Bun.which,
    private env: Record<string, string | undefined> = process.env,
    private now: () => number = () => performance.now(),
  ) {}

  private async call(bin: string, args: string[], until: number) {
    const remaining = until - this.now();
    const operation = `hc ${args[0]}${args[0] === "server" ? " status" : ""}`;
    if (remaining <= 0)
      throw new Error(`${operation} exceeded the read budget`);
    const result = await this.query([bin, ...args], Math.ceil(remaining), {
      graceMs: 0,
      // hc get and read acknowledge a child's status if they run as its
      // parent terminal. The dashboard is a viewer, not that parent.
      env: { ...this.env, HC_TERMINAL_ID: undefined },
    });
    if (result.timedOut)
      throw new Error(`${operation} exceeded the read budget`);
    if (result.status !== 0)
      throw new Error(`${operation} exited ${result.status}`);
    return result.out;
  }

  private async core(bin: string, until: number): Promise<string> {
    const out = await this.call(bin, ["server", "status", "--json"], until);
    const id = object(object(json(out, "hc server status"))?.core)?.id;
    if (typeof id !== "string" || !coreId.test(id))
      throw new Error("hc server status returned no core id");
    return id;
  }

  private own(core: string): string | undefined {
    const managed = managedTerminal(this.env);
    return (
      localTerminal(this.env) ??
      (managed?.core === core ? managed.address : undefined)
    );
  }

  async sample({
    procs,
    processRead,
  }: Pick<ProcessReading, "procs" | "processRead">): Promise<EngineReading> {
    const bin = this.which("hc");
    if (!bin) return engineAbsent;
    // Even status may start a core. Only this sample can admit its commands.
    if (!procs.some(isRunningHerdrCore)) {
      const complete = processRead === "complete";
      return {
        ...engineAbsent,
        capability: {
          ...engineAbsent.capability,
          failure: complete ? "incomplete" : "unreadable",
          detail: complete
            ? coreStopped
            : "The process read could not establish a running Herdr core",
        },
      };
    }
    const until = this.now() + readBudgetMs;
    const terminals = new Map<string, TerminalMetadata>();
    let core: string | undefined;
    let own: string | undefined;
    try {
      core = await this.core(bin, until);
      own = this.own(core);
      const candidates = new Set<string>();
      for (const proc of procs) {
        if (!proc.tool) continue;
        const managed = managedTerminal(proc.env);
        const address = managed
          ? managed.core === core
            ? managed.address
            : undefined
          : localTerminal(proc.env);
        if (address) candidates.add(address);
      }
      if (candidates.size > 0) {
        const listed = addresses(await this.call(bin, ["ls", "--json"], until));
        for (const address of candidates)
          if (listed.has(address))
            terminals.set(address, await this.get(bin, address, until));
      }
      return {
        capability: {
          ...engineAbsent.capability,
          available: true,
          failure: null,
          detail: "",
        },
        core,
        own,
        terminals,
      };
    } catch (error) {
      return {
        capability: {
          ...engineAbsent.capability,
          failure: "unreadable",
          detail: error instanceof Error ? error.message : String(error),
        },
        core,
        own,
        terminals,
      };
    }
  }

  private async get(bin: string, address: string, until: number) {
    return metadata(
      await this.call(bin, ["get", "--json", address], until),
      address,
    );
  }

  /** Validate again immediately before a terminal command uses the address. */
  private async verified(
    bin: string,
    target: TerminalIdentity,
    agent: ProcessIdentity,
    procRoot: string,
    until: number,
    signal: AbortSignal,
  ) {
    if ((await this.core(bin, until)) !== target.core)
      throw new Error("Herdr is not answering on this terminal's core");
    if (this.own(target.core) === target.address)
      throw new Error("vsys is drawing in this Herdr terminal");
    const info = await this.get(bin, target.address, until);
    if (
      !info.foreground ||
      !(await liveBinding(procRoot, agent, info.foreground, signal))
    )
      throw new Error("Herdr cannot confirm this agent is in the terminal");
    if ((await this.core(bin, until)) !== target.core)
      throw new Error(
        "The selected Herdr core changed while verifying the terminal",
      );
    signal.throwIfAborted();
    return info;
  }

  private async requireLiveCore(readCore: ReadHerdrCore, signal: AbortSignal) {
    const bin = this.which("hc");
    if (!bin) throw new Error(engineAbsent.capability.detail);
    const running = await readCore(signal);
    signal.throwIfAborted();
    if (!running) throw new Error(coreStopped);
    return bin;
  }

  async capture(
    target: TerminalIdentity,
    agent: ProcessIdentity,
    procRoot: string,
    closed: AbortSignal,
    readCore: ReadHerdrCore,
  ): Promise<string[]> {
    const until = this.now() + readBudgetMs;
    const signal = AbortSignal.any([closed, AbortSignal.timeout(readBudgetMs)]);
    const bin = await this.requireLiveCore(readCore, signal);
    const before = await this.verified(
      bin,
      target,
      agent,
      procRoot,
      until,
      signal,
    );
    const screen = object(
      json(
        await this.call(bin, ["read", "--json", target.address], until),
        "hc read",
      ),
    )?.text;
    if (typeof screen !== "string")
      throw new Error("hc read returned no screen");
    const after = await this.verified(
      bin,
      target,
      agent,
      procRoot,
      until,
      signal,
    );
    if (after.created !== before.created)
      throw new Error("Herdr replaced this terminal during capture");
    return paneLines(screen);
  }

  async attachCommand(
    target: TerminalIdentity,
    agent: ProcessIdentity,
    procRoot: string,
    closed: AbortSignal,
    readCore: ReadHerdrCore,
  ): Promise<string[]> {
    const until = this.now() + readBudgetMs;
    const signal = AbortSignal.any([closed, AbortSignal.timeout(readBudgetMs)]);
    const bin = await this.requireLiveCore(readCore, signal);
    await this.verified(bin, target, agent, procRoot, until, signal);
    return [bin, "attach", target.address];
  }
}

/** A sample can outlive a PID; check the live chain and controlling tty. */
async function liveBinding(
  root: string,
  agent: ProcessIdentity,
  foreground: number,
  signal: AbortSignal,
): Promise<boolean> {
  const stat = async (pid: number) =>
    parseStat(
      await readFile(join(root, String(pid), "stat"), {
        encoding: "utf8",
        signal,
      }),
    );
  try {
    const own = await stat(process.pid);
    let child = await stat(agent.pid);
    if (child.start !== agent.start || child.state === "Z") return false;
    const seen = new Set([child.pid]);
    while (child.pid !== foreground) {
      if (child.ppid <= 0 || seen.has(child.ppid)) return false;
      const parent = await stat(child.ppid);
      if (!isProcessParent(parent, child)) return false;
      seen.add(parent.pid);
      child = parent;
    }
    return (
      child.state !== "Z" &&
      child.pid !== own.pid &&
      (child.tty === 0 || child.tty !== own.tty)
    );
  } catch (error) {
    signal.throwIfAborted();
    if (
      ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return false;
    throw error;
  }
}
