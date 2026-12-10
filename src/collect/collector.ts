import { realpathSync } from "node:fs";
import { join } from "node:path";
import { agentToolsPath, loadAgentTools } from "../config/agent-tools";
import { AlertEngine } from "../model/alerts";
import { laneProjection } from "../model/lanes";
import type { Capability, EngineDetail, Snapshot } from "../model/types";
import { processesUnread } from "../model/verdict";
import { type FinishedScrubMemory, StorageCollector } from "./btrfs";
import {
  type Outcome,
  probeAgentSlice,
  probeCapabilities,
  probeIoStat,
  probeTmux,
  udisksCapabilitySource,
  unitDirs,
} from "./capabilities";
import { collectDeviceWrites, collectGroups } from "./cgroups";
import { EngineReader, engineAbsent } from "./hc";
import { Reader } from "./io";
import { KernelLog, probeKernelLog } from "./kernel-log";
import {
  cgroupMount,
  kernelCgroupRoot,
  type MountInfo,
  readMounts,
} from "./mounts";
import { ProcessThread } from "./process-thread";
import {
  type OpenFiles,
  ProcessCollector,
  type ProcessReading,
  type ProcessRequest,
  type ProcessSource,
} from "./procs";
import { SccacheCollector } from "./sccache";
import { agentScratchDirs } from "./scratch";
import type { ScrubUnits } from "./scrub-timers";
import { ServiceCpu } from "./services";
import type { CollectionConfig } from "./settings";
import { collectSystem } from "./system";
import { ownPaneSet, type PaneSet, readPanes } from "./tmux";
import { Udisks } from "./udisks";
import { readWardenStatus } from "./warden-status";

export interface SampleOptions {
  /** Skip scratch collection for cheap consumers that must treat it as unknown. */
  skipScratch?: boolean;
  /**
   * Skip the kernel log for the same consumers. A collector's first search
   * reads every boot the journal holds, which a one-shot run pays in full.
   */
  skipKernelLog?: boolean;
}
/**
 * Reading the tmux server: the probe that decides the capability, and the one
 * call per sample that resolves every lane's pane. A collector given none
 * reads no tmux at all; `createCollector()` always supplies the real one.
 */
export interface TmuxReader {
  probe: () => Outcome;
  panes: () => Promise<PaneSet>;
}
const noTmux: Outcome = {
  failure: "absent",
  detail: "this collector was given no tmux reader",
};
/**
 * Searching the kernel log: the probe that decides the capability, and the
 * log each sample searches from the cursor the last search ended on. A
 * collector given none reads no journal; `createCollector()` always supplies
 * one, with the probe it was given.
 */
export interface KernelLogReader {
  probe: () => Outcome;
  log: KernelLog;
}
const noKernelLog: Outcome = {
  failure: "absent",
  detail: "this collector was given no kernel log reader",
};

/**
 * How long a sample waits for its processes. One process file whose read
 * blocks in the kernel would otherwise hold every later sample.
 */
const processDeadlineMs = 2000;

/** The scheduler awaits each sample, so ticks cannot overlap. */
export class Collector {
  private previous?: Snapshot;
  /** The previous sample's performance.now(), which rates divide over. */
  private previousStart?: number;
  private storage: StorageCollector;
  /**
   * The kernel log this collector searches, null where it cannot. It is
   * handed to a replacement collector, so a settings change resumes from its
   * cursor rather than searching every boot again.
   */
  readonly kernelLog: KernelLog | null;
  private engine = new AlertEngine();
  private processes: ProcessSource;
  /**
   * The temporary directories the last sample that read processes found
   * agents naming. A sample that read none measures these, so an agent's
   * directory and its quota warning outlast a read that did not finish.
   */
  private agentScratch: string[] = [];
  /** A process read an earlier sample stopped waiting for, until it settles. */
  private lateRead?: Promise<void>;
  private controller = new AbortController();
  /**
   * Probed once: a kernel interface does not appear or vanish between ticks.
   * The agent slice is not one of these and is read with each sample's groups.
   * tmux is the exception, and only half of it. Whether tmux is on the path is
   * as static as the rest; whether a server answers is not, and this program
   * is a dashboard for agents that start after it. The scrub report directory
   * is the other: the reader creates it by installing the reporter vsys
   * offers, so each sample takes it from the storage read of the reports. The
   * drive report directory is taken the same way, for the same reason.
   * io-stat is probed once for the root's own delegation, but `probeIoStat`
   * refines it with each sample's groups, because a slice between the root
   * and the agent scopes can form, or withhold io, after vsys starts.
   */
  private capabilities: Capability[];
  /** tmux is installed, so a read is worth attempting however it went last. */
  private tmuxOnPath: boolean;
  /** A server answered the last time vsys asked, the startup probe included. */
  private tmuxServed: boolean;
  constructor(
    readonly config: CollectionConfig,
    ticksPerSecond: number,
    pageSize: number,
    private live = false,
    /**
     * A collector given none spawns no build cache; `createCollector()`
     * passes the predecessor's, or a new one.
     */
    readonly sccache?: SccacheCollector,
    /** A collector given none runs no tmux. */
    private tmux?: TmuxReader,
    /**
     * The program reads processes on a thread of its own; a collector given
     * none reads them in its caller's thread, with the same code.
     */
    processes?: ProcessSource,
    /**
     * Where the agent slice's unit file is looked for. A collector given none
     * reads no systemd configuration; `createCollector()` passes the host's
     * unit directories.
     */
    private units: string[] = [],
    /** A collector given none reads no journal. */
    kernelLog?: KernelLogReader,
    /**
     * A collector given none asks no system bus; `createCollector()` always
     * passes a new one.
     */
    udisks?: Udisks,
    /**
     * A predecessor's own `FinishedScrubMemory`, shared rather than copied,
     * so a settings change that replaces this collector while the
     * predecessor's sample is still finishing never reads a stopped-early
     * report as if nothing had ever finished, or ever found damage. Absent
     * unless a caller supplies one, so a collector built fresh starts with no
     * memory.
     */
    sharedFinishedScrub?: FinishedScrubMemory,
    /** A collector given none reads no scrub unit. */
    scrubUnits?: ScrubUnits,
    /** A predecessor's checkpoints, so a settings change keeps each window. */
    readonly serviceCpu = new ServiceCpu(),
    /**
     * The warden's status file. A collector given none reads no warden, and
     * its sample carries no leftovers reading and no warden warning.
     */
    private wardenStatus?: string,
    private herdr?: EngineReader,
  ) {
    this.processes =
      processes ?? new ProcessCollector(config, ticksPerSecond, pageSize);
    this.capabilities = probeCapabilities(
      config,
      tmux?.probe ?? (() => noTmux),
      kernelLog?.probe ?? (() => noKernelLog),
    );
    // A log this user cannot search is a capability with its reason, probed
    // once. Searching it anyway would add the same source error every sample.
    const searchable =
      this.capabilities.find((cap) => cap.id === "kernel-log")?.available ===
      true;
    this.kernelLog = kernelLog && searchable ? kernelLog.log : null;
    this.storage = new StorageCollector(
      this.kernelLog,
      udisks ?? null,
      sharedFinishedScrub,
      scrubUnits ?? null,
    );
    const probed = this.capabilities.find((cap) => cap.id === "tmux");
    this.tmuxOnPath = probed !== undefined && probed.failure !== "absent";
    this.tmuxServed = probed?.available === true;
  }
  /**
   * This process's live memory of each filesystem's last finished scrub, to
   * share with a replacement collector built on a settings change: both
   * collectors write through the same object, so a report that finishes on
   * this one after the replacement is built is never lost to a copy taken
   * too early.
   */
  get lastFinishedScrub(): FinishedScrubMemory {
    return this.storage.finishedScrubMemory();
  }
  /**
   * What the last read of a capability asked again each sample says, carried
   * into the next sample: whether a tmux server answers, and whether the
   * scrub and drive report directories exist yet.
   *
   * `source` names what actually decided this sample's outcome, for a
   * capability whose answer can come from somewhere other than the probed
   * path (the `smart` fallback through udisks2). Omitted, the capability
   * keeps the source its last read set.
   */
  private record(
    id: "tmux" | "scrub" | "smart",
    outcome: Outcome,
    source?: string,
  ): void {
    this.capabilities = this.capabilities.map((cap) =>
      cap.id === id
        ? {
            ...cap,
            available: outcome === null,
            failure: outcome?.failure ?? null,
            detail: outcome?.detail ?? "",
            source: source ?? cap.source,
          }
        : cap,
    );
  }
  /**
   * This sample's processes, or none and an unknown reading when the read
   * misses the deadline. Ending a thread cannot interrupt a read blocked in
   * the kernel, and a fresh thread would block on the same file, so a late
   * read is left to finish and no sample asks again until it has. Its answer
   * describes an earlier moment and is dropped.
   */
  private async readProcesses(
    r: Reader,
    request: ProcessRequest,
  ): Promise<ProcessReading> {
    const unknown: ProcessReading = {
      procs: [],
      errors: [],
      processRead: "unknown",
    };
    if (this.lateRead) {
      r.error(
        this.config.procRoot,
        "A process read from an earlier sample has not finished",
      );
      return unknown;
    }
    const read = this.processes.collect(request, this.controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), processDeadlineMs);
    });
    try {
      const reading = await Promise.race([read, late]);
      if (reading) return reading;
    } catch (error) {
      this.controller.signal.throwIfAborted();
      r.error(this.config.procRoot, error);
      return unknown;
    } finally {
      clearTimeout(timer);
    }
    const forget = () => {
      this.lateRead = undefined;
    };
    this.lateRead = read.then(forget, forget);
    r.error(
      this.config.procRoot,
      `The process read did not finish within ${processDeadlineMs} ms`,
    );
    return unknown;
  }
  /**
   * The scratch files these processes hold open, read where this collector
   * reads processes. A late process read still holds that thread, so the
   * request is refused rather than queued behind a read that may never end.
   */
  openFiles(pids: number[], dirs: string[]): Promise<OpenFiles> {
    if (this.lateRead)
      return Promise.reject(
        new Error("A process read from an earlier sample has not finished"),
      );
    return this.processes.openFiles(pids, dirs, this.controller.signal);
  }
  /** The last readable rows nominate terminals for fresh proof. */
  private engineCandidates?: Pick<Snapshot, "terminalRows" | "procs">;
  private engineTarget(key: string, laneId?: string) {
    const candidates = this.engineCandidates;
    const row = candidates?.terminalRows?.find(
      (row) =>
        row.rowKey === key && (laneId === undefined || row.id === laneId),
    );
    const agent = candidates?.procs.find((proc) => proc.pid === row?.mainPid);
    if (!row || !agent) return;
    return {
      id: row.id,
      request: {
        target: row.engine,
        agent,
        procRoot: this.config.procRoot,
        closed: this.controller.signal,
        readCore: this.readHerdrCore,
      },
    };
  }
  private sameEngineAgent(
    key: string,
    before: NonNullable<ReturnType<Collector["engineTarget"]>>,
  ): boolean {
    const after = this.engineTarget(key, before.id)?.request.agent;
    const agent = before.request.agent;
    return after?.pid === agent.pid && after.start === agent.start;
  }
  private pendingHerdrCore?: AbortSignal;
  private readHerdrCore = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!this.pendingHerdrCore && this.lateRead)
      throw new Error("A process read from an earlier sample has not finished");
    // Each caller waits for the slot, then takes its own process reading.
    // A sample queued ahead of this proof can time out while waiting for it.
    while (this.pendingHerdrCore) {
      const wake = AbortSignal.any([this.pendingHerdrCore, signal]);
      await new Promise<void>((resolve) => {
        wake.addEventListener("abort", () => resolve(), { once: true });
      });
      signal.throwIfAborted();
    }
    // Expiring the caller cannot cancel a kernel read or discard the process
    // worker's counters. Queued requests still check the deadline at startup.
    const read = this.processes.herdrCore(this.controller.signal, signal);
    const finished = new AbortController();
    this.pendingHerdrCore = finished.signal;
    return new Promise<boolean>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const release = () => {
        this.pendingHerdrCore = undefined;
        signal.removeEventListener("abort", abort);
        finished.abort();
      };
      void read.then(
        (running) => {
          release();
          resolve(running);
        },
        (error) => {
          release();
          reject(error);
        },
      );
    });
  };
  async readEngineDetail(key: string, laneId?: string): Promise<EngineDetail> {
    const target = this.engineTarget(key, laneId);
    if (!target || !this.herdr)
      return { kind: "identity", reason: "This lane has no live Herdr claim" };
    const detail = await this.herdr.detail(target.request);
    return this.sameEngineAgent(key, target)
      ? detail
      : { kind: "identity", reason: "The agent changed during the Herdr read" };
  }
  async engineAttachCommand(key: string, laneId?: string): Promise<string[]> {
    const target = this.engineTarget(key, laneId);
    if (!target || !this.herdr)
      throw new Error("This lane has no live Herdr claim");
    const command = await this.herdr.attachCommand(target.request);
    if (!this.sameEngineAgent(key, target))
      throw new Error("The agent changed before the Herdr jump");
    return command;
  }
  close(): void {
    this.controller.abort();
    this.processes.close();
    this.storage.close();
  }
  async sample(
    time = Date.now(),
    measure?: (source: string, durationMs: number) => void,
    options: SampleOptions = {},
  ): Promise<Snapshot> {
    this.controller.signal.throwIfAborted();
    const start = performance.now();
    let previousMark = start;
    const mark = (source: string) => {
      if (measure) {
        const now = performance.now();
        measure(source, now - previousMark);
        previousMark = now;
      }
    };
    const r = new Reader();
    const c = this.config;
    // A wall-clock step would divide real counter deltas by the wrong time.
    const elapsed =
      this.previousStart === undefined ? 0 : start - this.previousStart;
    const mountInfo = readMounts(r, c.procRoot);
    let kernelRoot: string | undefined;
    let mounted: { path: string; mount: MountInfo } | undefined;
    try {
      const path = realpathSync(c.cgroupRoot);
      kernelRoot = kernelCgroupRoot(path, mountInfo ?? []);
      const mount = cgroupMount(path, mountInfo ?? []);
      if (mount) mounted = { path, mount };
    } catch (error) {
      r.error(c.cgroupRoot, error);
    }
    mark("mounts");
    const system = collectSystem(r, c);
    mark("system");
    const groups = collectGroups(
      r,
      c.cgroupRoot,
      this.previous?.groups ?? [],
      elapsed,
      mounted,
    );
    if (kernelRoot !== undefined)
      for (const group of groups)
        group.kernelPath = join(kernelRoot, group.path);
    mark("cgroups");
    const processes = await this.readProcesses(r, {
      time: start,
      uptime: system.uptime,
      groups: groups.map((g) => ({ pids: g.pids, kernelPath: g.kernelPath })),
    });
    const procs = processes.procs;
    r.errors.push(...processes.errors);
    if (!processesUnread(processes))
      this.agentScratch = agentScratchDirs(procs);
    mark("processes");
    const storage = await this.storage.collect(
      r,
      c,
      time,
      mountInfo,
      !this.live,
      options.skipScratch ?? false,
      this.agentScratch,
      options.skipKernelLog ?? false,
      () => time + (performance.now() - start),
    );
    // The scrub capability comes from the same asynchronous listing the
    // reports were read from, so the two never disagree within a sample. A
    // collection that never listed the directory leaves the last answer.
    if (this.storage.scrubDir !== undefined)
      this.record("scrub", this.storage.scrubDir);
    if (this.storage.smartDir !== undefined) {
      // No report directory is not the same as no lifetime writes: udisks2
      // can still answer for a drive with none, and Storage's own row already
      // takes that reading (`collectDevices`). A device udisks actually
      // supplied a number for must stand the capability up with it, or
      // Settings tells the reader Storage has nothing when it does not.
      const udisksSupplies =
        storage.devices?.some((d) => d.source === "udisks") ?? false;
      // The capability's source names whichever read actually answered this
      // sample, not the probed directory: a machine with no report
      // directory still names it once the fallback stops supplying.
      this.record(
        "smart",
        udisksSupplies ? null : this.storage.smartDir,
        udisksSupplies ? udisksCapabilitySource : c.smartDir,
      );
    }
    // Device totals cover the whole machine, so they are read above the watched tree.
    storage.deviceWrites = collectDeviceWrites(r, c.cgroupTop);
    this.controller.signal.throwIfAborted();
    mark("storage");
    const services = this.serviceCpu.read(r, c.cgroupTop, start);
    mark("services");
    const sccache = await this.sccache?.collect(r, time);
    this.controller.signal.throwIfAborted();
    mark("sccache");
    // Attempt the read whenever tmux is installed: an agent server can start
    // after the dashboard. One list-panes call also probes availability. A
    // refused call measured a median 1.06 ms against 1.26 ms for an answer.
    // Keep the own-pane identity from the environment even when addresses are
    // unread, so capture cannot read this screen.
    let panes = ownPaneSet();
    if (this.tmux && this.tmuxOnPath)
      try {
        panes = await this.tmux.panes();
        this.record("tmux", null);
        this.tmuxServed = true;
      } catch (error) {
        // A server that never answered is a capability with a reason, which
        // Settings shows. Reporting it as an unreadable source instead would
        // put `1 sources unreadable` on the status line for the whole life of
        // a machine that has tmux installed and simply is not running it.
        // Losing a server that was answering is the thing worth a line.
        if (this.tmuxServed) r.error("tmux list-panes", error);
        this.tmuxServed = false;
        this.record("tmux", {
          failure: "incomplete",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    mark("tmux");
    this.controller.signal.throwIfAborted();
    const warden =
      this.wardenStatus === undefined
        ? undefined
        : readWardenStatus(r, this.wardenStatus, time);
    mark("leftovers");
    const capabilities = [
      ...this.capabilities.map((cap) =>
        cap.id === "io-stat" ? probeIoStat(c, groups, cap) : cap,
      ),
      probeAgentSlice(c, groups, this.units),
      this.herdr?.capability(processes) ?? engineAbsent,
    ];
    const s: Snapshot = {
      capabilities,
      time,
      durationMs: performance.now() - start,
      system,
      groups,
      procs,
      processRead: processes.processRead,
      storage,
      ...laneProjection(
        groups,
        procs,
        c,
        system.cores,
        panes,
        capabilities,
        processes.processRead,
      ),
      alerts: [],
      errors: r.errors,
      services,
      ...(sccache ? { sccache } : {}),
      ...(warden ? { leftovers: warden.leftovers } : {}),
      ...(warden?.nearLimits ? { wardenNearLimits: warden.nearLimits } : {}),
    };
    s.alerts = this.engine.evaluate(s, c);
    mark("model");
    s.durationMs = performance.now() - start;
    if (!processesUnread(s))
      this.engineCandidates = s.terminalRows
        ? { terminalRows: s.terminalRows, procs }
        : undefined;
    this.previous = s;
    this.previousStart = start;
    return s;
  }
}

/**
 * getconf reads libc's clock and page units; no machine-specific constants.
 * The predecessor's build cache reader is carried over, so its counts stay
 * measured since vsys started rather than since the last settings change, and
 * so is the kernel log it was searching, so the replacement resumes from that
 * cursor rather than searching every boot again. Its memory of each
 * filesystem's last finished scrub is shared, not copied, so a sample still
 * finishing on the predecessor when this runs still lands in the same
 * memory the replacement reads, and a settings change never reads a
 * stopped-early report as if nothing had ever finished, or ever found
 * damage. The agent-tool install locations and desktop paths come from the
 * shared agent-tool data and its overlay, read again for every collector
 * built.
 */
export async function createCollector(
  c: CollectionConfig,
  live = true,
  previous?: {
    sccache?: SccacheCollector;
    kernelLog?: KernelLog | null;
    lastFinishedScrub?: FinishedScrubMemory;
    serviceCpu?: ServiceCpu;
  },
  toolsPath = agentToolsPath,
  /** Injectable so a caller can stub the journal probe. */
  kernelLogProbe: () => Outcome = probeKernelLog,
  /**
   * With none the collector reads no scrub unit. The program passes
   * `packagedScrubUnits`.
   */
  scrubUnits?: ScrubUnits,
  /**
   * With none the collector reads no warden. The program passes
   * `wardenStatusPath()`.
   */
  wardenStatus?: string,
): Promise<Collector> {
  const read = async (name: string) => {
    const child = Bun.spawn(["getconf", name], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const n = Number(out.trim());
    if (code !== 0 || !Number.isInteger(n) || n <= 0)
      throw new Error(`getconf ${name} failed: ${error}`);
    return n;
  };
  const [ticks, pages, tools] = await Promise.all([
    read("CLK_TCK"),
    read("PAGESIZE"),
    loadAgentTools(toolsPath),
  ]);
  const sccache = previous?.sccache ?? new SccacheCollector();
  // Every collector built here gets the real tmux reader, the kernel log
  // with the probe given, a Udisks reader and a build cache.
  return new Collector(
    c,
    ticks,
    pages,
    live,
    sccache,
    { probe: probeTmux, panes: readPanes },
    new ProcessThread(c, ticks, pages, tools),
    unitDirs(),
    {
      probe: kernelLogProbe,
      log: previous?.kernelLog ?? new KernelLog(),
    },
    new Udisks(),
    previous?.lastFinishedScrub,
    scrubUnits,
    previous?.serviceCpu,
    wardenStatus,
    new EngineReader(),
  );
}
