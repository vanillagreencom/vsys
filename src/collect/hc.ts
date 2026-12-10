import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { safe } from "../model/export";
import type {
  Capability,
  EngineDetail,
  LaneEngineTerminal,
  Proc,
} from "../model/types";
import { spawnText } from "./io";
import {
  isProcessParent,
  isRunningHerdrCore,
  type ProcessReading,
  parseStat,
} from "./procs";
import { paneLines } from "./tmux";

// Herdr v0.1.23, terminals.rs::address.
const localAddress = /^t[1-9][0123456789bcdfghjkmnpqrstvwxyz]*$/;
const coreId = /^[a-zA-Z0-9_-]+$/;

/** agent-runtime sets the core and local address when it launches into Herdr. */
export function managedTerminal(
  env: Record<string, string | undefined>,
): LaneEngineTerminal | undefined {
  const parts = env.AGENT_RUNTIME_TERMINAL?.split("/");
  if (parts?.length !== 2) return;
  const [core, address] = parts;
  if (core && address && coreId.test(core) && localAddress.test(address))
    return { core, address };
}

type Query = typeof spawnText;
type ProcessIdentity = Pick<Proc, "pid" | "start">;
type TerminalProcess = Pick<Proc, "pid" | "state" | "tty" | "pgrp" | "tpgid">;
type ReadHerdrCore = (signal: AbortSignal) => Promise<boolean>;

const coreStopped = "No Herdr core is running";
const ownTerminal = "vsys is drawing in this Herdr terminal";
const unproved = "Herdr cannot confirm this agent is in the terminal";

/** Default refresh is one second; hc can use at most a quarter of it. */
const readBudgetMs = 250;

function unavailable(
  failure: NonNullable<Capability["failure"]>,
  detail: string,
): Capability {
  return { id: "hc", source: "hc", available: false, failure, detail };
}

export const engineAbsent = unavailable("absent", "hc is not on PATH");

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function json(text: string, operation: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // JSON.parse errors can quote terminal content.
    throw new Error(`${operation} returned invalid JSON`);
  }
}

function metadata(text: string, address: string) {
  const row = object(json(text, "hc get"));
  const pid = object(row?.foreground)?.pid;
  const created = row?.created_ms;
  if (
    row?.address !== address ||
    typeof created !== "number" ||
    !Number.isSafeInteger(created) ||
    created < 0
  )
    throw new Error("hc get did not identify the requested terminal");
  return {
    foreground:
      row.state === "live" &&
      typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0
        ? pid
        : undefined,
    created,
    name: typeof row.name === "string" ? safe(row.name) : "",
    title: typeof row.title === "string" ? row.title : "",
  };
}

/** Herdr's last reported foreground PID must still own the kernel's tty. */
function terminalForeground(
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

function commandKind(error: string): string | undefined {
  let kind: unknown;
  try {
    kind = object(object(JSON.parse(error))?.error)?.kind;
  } catch {
    // A diagnostic can contain terminal content. Keep only known kinds.
  }
  if (typeof kind === "string" && reportedKinds.has(kind)) return kind;
}

/** A reachable core can still refuse to prove a particular terminal. */
class TerminalRefusal extends Error {}

function diagnostic(error: unknown): string {
  return safe(error instanceof Error ? error.message : error);
}

interface TerminalRequest {
  target: LaneEngineTerminal;
  agent: ProcessIdentity;
  procRoot: string;
  closed: AbortSignal;
  readCore: ReadHerdrCore;
}

/** Herdr commands share the CLI's endpoint selection and a fresh process gate. */
export class EngineReader {
  private lastRead?: Capability;
  private readId = 0;
  constructor(
    private query: Query = spawnText,
    private which: (name: string) => string | null = Bun.which,
    private env: Record<string, string | undefined> = process.env,
  ) {}

  /** The sample reads only PATH and its own process table. */
  capability({
    procs,
    processRead,
  }: Pick<ProcessReading, "procs" | "processRead">): Capability {
    if (!this.which("hc")) return engineAbsent;
    if (!procs.some(isRunningHerdrCore))
      return processRead === "complete"
        ? unavailable("incomplete", coreStopped)
        : unavailable(
            "unreadable",
            "The process read could not establish a running Herdr core",
          );
    return (
      this.lastRead ??
      unavailable("incomplete", "No Herdr terminal has been read yet")
    );
  }

  private async call(
    bin: string,
    args: string[],
    until: number,
    signal: AbortSignal,
  ) {
    const remaining = until - performance.now();
    const operation = `hc ${args.filter((arg) => arg !== "--json").join(" ")}`;
    signal.throwIfAborted();
    if (remaining <= 0)
      throw new Error(`${operation} exceeded the read budget`);
    const result = await this.query([bin, ...args], Math.ceil(remaining), {
      graceMs: 0,
      signal,
      // Without a caller terminal, these commands acknowledge no child status.
      env: { ...this.env, HC_TERMINAL_ID: undefined },
    });
    signal.throwIfAborted();
    if (result.timedOut)
      throw new Error(`${operation} exceeded the read budget`);
    if (result.status !== 0) {
      const kind = commandKind(result.error);
      if (
        (args[0] === "get" || args[0] === "read") &&
        result.status === 3 &&
        kind === "not_found"
      )
        throw new TerminalRefusal("Herdr could not find this terminal");
      throw new Error(
        `${operation} exited ${result.status}${kind ? ` (${kind})` : ""}`,
      );
    }
    return result.out;
  }

  private async core(
    bin: string,
    until: number,
    signal: AbortSignal,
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

  private async boundTerminal(
    { target, agent, procRoot }: TerminalRequest,
    bin: string,
    until: number,
    signal: AbortSignal,
  ) {
    const { address, core } = target;
    const info = metadata(
      await this.call(bin, ["get", "--json", address], until, signal),
      address,
    );
    if ((await this.core(bin, until, signal)) !== core)
      throw new TerminalRefusal(
        "The selected Herdr core changed during the read",
      );
    if (
      info.foreground === undefined ||
      !(await liveBinding(procRoot, agent, info.foreground, signal))
    )
      throw new TerminalRefusal(unproved);
    signal.throwIfAborted();
    return info;
  }

  private async read<T>(
    request: TerminalRequest,
    operation: (
      bin: string,
      until: number,
      signal: AbortSignal,
      terminal: Awaited<ReturnType<EngineReader["boundTerminal"]>>,
    ) => Promise<T>,
  ): Promise<T> {
    const { target, closed, readCore } = request;
    const until = performance.now() + readBudgetMs;
    const signal = AbortSignal.any([closed, AbortSignal.timeout(readBudgetMs)]);
    signal.throwIfAborted();
    const own = managedTerminal(this.env);
    if (own?.core === target.core && own.address === target.address)
      throw new TerminalRefusal(ownTerminal);
    const bin = this.which("hc");
    if (!bin) throw new Error(engineAbsent.detail);
    const running = await readCore(signal);
    signal.throwIfAborted();
    if (!running) throw new Error(coreStopped);
    const id = ++this.readId;
    try {
      if ((await this.core(bin, until, signal)) !== target.core)
        throw new TerminalRefusal(
          "Herdr is not answering on this terminal's core",
        );
      const terminal = await this.boundTerminal(request, bin, until, signal);
      const result = await operation(bin, until, signal, terminal);
      signal.throwIfAborted();
      this.record(id);
      return result;
    } catch (error) {
      closed.throwIfAborted();
      if (error instanceof TerminalRefusal) this.record(id);
      else this.record(id, diagnostic(error));
      throw error;
    }
  }

  private record(id: number, failure?: string) {
    if (id !== this.readId) return;
    this.lastRead =
      failure === undefined
        ? { id: "hc", source: "hc", available: true, failure: null, detail: "" }
        : unavailable("unreadable", failure);
  }

  async detail(request: TerminalRequest): Promise<EngineDetail> {
    try {
      return await this.read(request, async (bin, until, signal, before) => {
        // The Terminal schema's `screen` field reports fidelity. ReadResult
        // carries the text. Both are described by `hc schema --json`.
        const screen = object(
          json(
            await this.call(
              bin,
              ["read", "--json", request.target.address],
              until,
              signal,
            ),
            "hc read",
          ),
        )?.text;
        if (typeof screen !== "string")
          throw new Error("hc read returned no screen");
        const after = await this.boundTerminal(request, bin, until, signal);
        if (after.created !== before.created)
          throw new TerminalRefusal(
            "Herdr replaced this terminal during capture",
          );
        const title = safe(after.title).trim();
        return {
          kind: "proved",
          name: after.name,
          ...(title ? { title } : {}),
          lines: paneLines(screen),
        };
      });
    } catch (error) {
      request.closed.throwIfAborted();
      return { kind: "identity", reason: diagnostic(error) };
    }
  }

  attachCommand(request: TerminalRequest): Promise<string[]> {
    return this.read(request, async (bin) => [
      bin,
      "attach",
      request.target.address,
    ]);
  }
}

/** A sample can outlive a PID. Check the live chain and controlling tty. */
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
    if (tty === undefined) return false;
    if (tty === own.tty) throw new TerminalRefusal(ownTerminal);
    return true;
  } catch (error) {
    signal.throwIfAborted();
    if (
      ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return false;
    throw error;
  }
}
