import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { safe } from "../model/export";
import type { Capability, Proc, SourceError } from "../model/types";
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

// Herdr v0.1.23, terminals.rs::address.
const localAddress = /^t[1-9][0123456789bcdfghjkmnpqrstvwxyz]*$/;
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
  ownTty?: number;
  terminals: ReadonlyMap<string, TerminalMetadata>;
  errors?: SourceError[];
}

type Query = typeof spawnText;
type ProcessIdentity = Pick<Proc, "pid" | "start">;
type TerminalProcess = Pick<Proc, "pid" | "state" | "tty" | "pgrp" | "tpgid">;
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

/** Herdr's last reported foreground PID must still own the kernel's tty. */
export function terminalForeground(
  agent: TerminalProcess,
  foreground: TerminalProcess,
): number | undefined {
  const tty = foreground.tty;
  if (
    tty !== undefined &&
    tty !== 0 &&
    agent.tty === tty &&
    agent.state !== "Z" &&
    foreground.state !== "Z" &&
    foreground.pgrp === foreground.pid &&
    foreground.tpgid === foreground.pgrp &&
    agent.pgrp === foreground.pgrp &&
    agent.tpgid === foreground.pgrp
  )
    return tty;
}

const reportedKinds = new Set([
  "forbidden",
  "internal",
  "not_found",
  "unavailable",
  "usage",
]);

function commandFailure(result: Awaited<ReturnType<Query>>): string {
  if (result.timedOut) return "exceeded the read budget";
  let kind: unknown;
  try {
    kind = object(object(JSON.parse(result.error))?.error)?.kind;
  } catch {
    // A diagnostic can contain a terminal's screen. Keep only known kinds.
  }
  return typeof kind === "string" && reportedKinds.has(kind)
    ? `exited ${result.status} (${kind})`
    : `exited ${result.status}`;
}

/** Default refresh is one second; hc can use at most a quarter of it. */
const readBudgetMs = 250;

const coreStopped = "No Herdr core is running";

/** One reader and endpoint selector for samples and on-demand operations. */
export class EngineReader {
  private nextCandidate?: string;
  constructor(
    private query: Query = spawnText,
    private which: (name: string) => string | null = Bun.which,
    private env: Record<string, string | undefined> = process.env,
    private now: () => number = () => performance.now(),
  ) {}

  private async call(
    bin: string,
    args: string[],
    until: number,
    signal?: AbortSignal,
  ) {
    const remaining = until - this.now();
    const operation = `hc ${args.filter((arg) => arg !== "--json").join(" ")}`;
    signal?.throwIfAborted();
    if (remaining <= 0)
      throw new Error(`${operation} exceeded the read budget`);
    const result = await this.query([bin, ...args], Math.ceil(remaining), {
      graceMs: 0,
      signal,
      // hc get and read acknowledge a child's status if they run as its
      // parent terminal. The dashboard is a viewer, not that parent.
      env: { ...this.env, HC_TERMINAL_ID: undefined },
    });
    signal?.throwIfAborted();
    if (result.timedOut || result.status !== 0)
      throw new Error(`${operation} ${commandFailure(result)}`);
    return result.out;
  }

  private async core(
    bin: string,
    until: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const out = await this.call(
      bin,
      ["server", "status", "--json"],
      until,
      signal,
    );
    const id = object(object(json(out, "hc server status"))?.core)?.id;
    if (typeof id !== "string" || !coreId.test(id))
      throw new Error("hc server status returned no core id");
    return id;
  }

  private own(core: string): string | undefined {
    const managed = managedTerminal(this.env);
    return managed?.core === core ? managed.address : undefined;
  }

  async sample(
    { procs, processRead }: Pick<ProcessReading, "procs" | "processRead">,
    signal?: AbortSignal,
  ): Promise<EngineReading> {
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
      core = await this.core(bin, until, signal);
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
      const ordered = [...candidates].sort();
      const start = Math.max(0, ordered.indexOf(this.nextCandidate ?? ""));
      const errors: SourceError[] = [];
      // A bare canonical address targets the selected core directly. Fleet
      // listing waits on remote peers and can leave no budget for this read.
      for (let offset = 0; offset < ordered.length; offset++) {
        const index = (start + offset) % ordered.length;
        const address = ordered[index];
        if (address === undefined) break;
        this.nextCandidate = address;
        if (this.now() >= until) {
          errors.push({
            source: `hc get ${address}`,
            message: "Herdr metadata read budget exhausted",
          });
          break;
        }
        try {
          terminals.set(address, await this.get(bin, address, until, signal));
        } catch (error) {
          signal?.throwIfAborted();
          errors.push({
            source: `hc get ${address}`,
            message: diagnostic(error),
          });
        }
        this.nextCandidate = ordered[(index + 1) % ordered.length];
      }
      const failed = errors[0];
      return {
        capability: {
          ...engineAbsent.capability,
          available: failed === undefined,
          failure: failed ? "unreadable" : null,
          detail: failed ? `${failed.source}: ${failed.message}` : "",
        },
        core,
        own,
        ownTty: procs.find((proc) => proc.pid === process.pid)?.tty,
        terminals,
        errors,
      };
    } catch (error) {
      signal?.throwIfAborted();
      return {
        capability: {
          ...engineAbsent.capability,
          failure: "unreadable",
          detail: diagnostic(error),
        },
        core,
        own,
        terminals,
        errors: [{ source: "hc server status", message: diagnostic(error) }],
      };
    }
  }

  private async get(
    bin: string,
    address: string,
    until: number,
    signal?: AbortSignal,
  ) {
    if (!localAddress.test(address))
      throw new Error("Invalid Herdr terminal address");
    return metadata(
      await this.call(bin, ["get", "--json", address], until, signal),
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
    if ((await this.core(bin, until, signal)) !== target.core)
      throw new Error("Herdr is not answering on this terminal's core");
    if (this.own(target.core) === target.address)
      throw new Error("vsys is drawing in this Herdr terminal");
    const info = await this.get(bin, target.address, until, signal);
    if ((await this.core(bin, until, signal)) !== target.core)
      throw new Error(
        "The selected Herdr core changed while verifying the terminal",
      );
    if (
      !info.foreground ||
      !(await liveBinding(procRoot, agent, info.foreground, signal))
    )
      throw new Error("Herdr cannot confirm this agent is in the terminal");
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
        await this.call(bin, ["read", "--json", target.address], until, signal),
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

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    const active = await stat(agent.pid);
    let child = active;
    if (child.start !== agent.start || child.state === "Z") return false;
    const seen = new Set([child.pid]);
    while (child.pid !== foreground) {
      if (child.ppid <= 0 || seen.has(child.ppid)) return false;
      const parent = await stat(child.ppid);
      if (!isProcessParent(parent, child)) return false;
      seen.add(parent.pid);
      child = parent;
    }
    const tty = terminalForeground(active, child);
    return tty !== undefined && tty !== own.tty;
  } catch (error) {
    signal.throwIfAborted();
    if (
      ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return false;
    throw error;
  }
}
