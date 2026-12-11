import { basename, isAbsolute, resolve } from "node:path";
import { scriptArgument } from "../collect/builds";
import { managedTerminal } from "../collect/hc";
import { processAncestors } from "../collect/procs";
import type { CollectionConfig } from "../collect/settings";
import {
  isPaneId,
  type PaneAddress,
  type PaneSet,
  serverComm,
  serverFields,
  targetPanes,
} from "../collect/tmux";
import {
  accountName,
  accountSource,
  firstEnv,
  jobserver,
  laneName,
  paneName,
  paneSocket,
  programName,
  unitLabel,
  windowTitle,
} from "./naming";
import { scopeMain } from "./scopes";
import type {
  Capability,
  Group,
  Lane,
  LaneEngineTerminal,
  LaneIdentity,
  Proc,
  ProcessRead,
  Snapshot,
  TerminalRow,
} from "./types";

/**
 * Whether a lane held no member read on its sample. A lane takes its main
 * process from its members, so a main PID of 0 is exactly that lane and names
 * no process. A build older than the unknown memory and age also stored both
 * for it as a synthetic 0, so every reader of a stored lane's memory or age
 * asks this, and so does the export before it writes the main PID.
 */
export const memberless = (mainPid: unknown): boolean => mainPid === 0;
export function inSlice(path: string, slice: string): boolean {
  return path.split("/").includes(slice);
}
/**
 * Whether agents are compared against the agent slice. Only a probe that found
 * the slice absent or masked stops the comparison, since systemd never starts
 * either: a slice vsys could not read, and a sample recorded before the probe
 * existed, keep it, so a failed read never silences an escaped agent.
 */
export function sliceCompared(capabilities: Capability[]): boolean {
  const failure = capabilities.find((cap) => cap.id === "agent-slice")?.failure;
  return failure !== "absent" && failure !== "masked";
}
/**
 * One rule for an escaped agent: a configured tool outside the agent slice, on
 * a machine that has one. Where there is no slice, no agent is outside it.
 */
export function escaped(
  p: Proc,
  c: CollectionConfig,
  capabilities: Capability[],
): boolean {
  return (
    p.tool !== null &&
    sliceCompared(capabilities) &&
    !inSlice(p.group, c.agentSlice)
  );
}
/** Temporary unconfirmed names cannot use a durable install-location entry. */
export function standIn(p: Proc, c: CollectionConfig): boolean {
  return p.tool === null && !!p.unconfirmedTool && temporaryProcess(p, c);
}
/** Home and Timeline judge the scope, not just its leading process. */
export function standInLane(
  lane: Lane,
  procs: Proc[],
  c: CollectionConfig,
): boolean {
  const members = procs.filter((p) => lane.pids.includes(p.pid));
  if (lane.tool !== "" || members.some((p) => p.tool !== null)) return false;
  return (
    temporaryPath(lane.cwd, c) || members.some((p) => temporaryProcess(p, c))
  );
}
function temporaryProcess(p: Proc, c: CollectionConfig): boolean {
  return [
    p.cwd,
    p.command[0],
    scriptArgument(p.command),
    p.unconfirmedPath,
  ].some((path) => temporaryPath(path, c));
}
function temporaryPath(
  path: string | null | undefined,
  c: CollectionConfig,
): boolean {
  if (path === undefined || path === null || !isAbsolute(path)) return false;
  const absolute = resolve(path);
  return (
    absolute.split("/").includes("tmp") ||
    c.scratchDirs.some((root) => {
      const dir = resolve(root);
      return (
        absolute === dir || absolute.startsWith(dir === "/" ? dir : `${dir}/`)
      );
    })
  );
}
/** An ancestor cgroup cap also limits a lane. */
export function dangerousCap(
  group: Group,
  groups: Group[],
  floor: number,
): boolean {
  return groups.some(
    (g) =>
      (g.path === "." ||
        g.path === group.path ||
        group.path.startsWith(`${g.path}/`)) &&
      limitsOf(g).some((max) => max < floor),
  );
}
/** A group's own memory.max and the tightest one above the configured root. */
const limitsOf = (g: Group): number[] =>
  [g.max, g.above?.max ?? null].filter((max) => max !== null);
/**
 * The tightest memory.max on the group itself or on any of its ancestors. An
 * unlimited cap and an unread cgroup tree are different answers, so the caller
 * never reports a lane as unlimited on data it could not read.
 */
export function effectiveMax(
  groups: Group[],
  path: string,
): { max: number | null; known: boolean } {
  const covering = groups.filter(
    (g) => g.path === "." || g.path === path || path.startsWith(`${g.path}/`),
  );
  const limits = covering.flatMap(limitsOf);
  return {
    max: limits.length ? Math.min(...limits) : null,
    known:
      covering.length > 0 &&
      covering.every((g) => g.maxRead && g.above?.read !== false),
  };
}
/**
 * The configured group covering a process's absolute kernel cgroup path: the
 * one whose `kernelPath` equals it, or is its nearest ancestor. `effectiveMax`
 * only matches root-relative paths, so a group-less lane — whose cgroup is
 * that absolute kernel path, not one of vsys's own group paths — has to
 * resolve to a group here first. None found, root included, means the
 * process sits outside the configured root.
 */
export function coveringGroup(
  groups: Group[],
  kernelPath: string,
): Group | null {
  let best: Group | null = null;
  let bestKernelPath = "";
  for (const g of groups) {
    const groupKernelPath = g.kernelPath;
    if (groupKernelPath === undefined) continue;
    // "/" is the mount root: every real kernel path already starts with it,
    // so "/" plus a separator would build "//", which none of them start
    // with, and the plain equality check never matches a deeper path either.
    const covers =
      groupKernelPath === kernelPath ||
      (groupKernelPath === "/"
        ? kernelPath.startsWith("/")
        : kernelPath.startsWith(`${groupKernelPath}/`));
    if (!covers) continue;
    if (best === null || groupKernelPath.length > bestKernelPath.length) {
      best = g;
      bestKernelPath = groupKernelPath;
    }
  }
  return best;
}
/**
 * A blocked lane waits on storage or on memory reclaim. The resource with the
 * higher stall share is the one to name; unknown pressure names neither.
 */
export function blockedOn(
  io: number | null,
  memory: number | null,
): "io" | "memory" | null {
  if ((io ?? 0) <= 0 && (memory ?? 0) <= 0) return null;
  return (io ?? 0) >= (memory ?? 0) ? "io" : "memory";
}
/**
 * Whether a lane's pane is the pane vsys draws in.
 *
 * `no` is the dangerous answer: it is the only one that permits a capture, so
 * it is the only one the pane map has to have spoken for. Anything undecided
 * says so instead, which costs a reader one terminal where a wrong `no` costs
 * the capture that draws vsys's screen inside itself, one copy deeper on every
 * sample.
 *
 * `docs/architecture/lanes.md` holds the rule the three answers serve.
 */
export function ownPaneMark(
  target: string,
  own: string,
  elsewhere: boolean,
  panes: Map<string, PaneAddress>,
  handle: string | null,
): Lane["self"] {
  if (target === "" || own === "" || elsewhere) return "no";
  const named = targetPanes(target, panes);
  // `no` permits the capture, so it needs the map to have spoken about vsys's
  // own pane. A handle target is compared against vsys's own handle directly
  // and needs no map entry; every other target does, and a listing that came
  // back without vsys's own row settles nothing about the panes beside it.
  if (named.size > 0 && !named.has(own) && (isPaneId(target) || panes.has(own)))
    return "no";
  return (named.size === 1 && named.has(own)) || handle === own
    ? "yes"
    : "unknown";
}
/** Alarmed scopes stay visible even when their slice is not watched. */
export const laneRowKey = (lane: Lane): string => lane.rowKey ?? lane.id;

function terminalKey(terminal: LaneEngineTerminal): string {
  return `hc:${terminal.core}/${terminal.address}`;
}

export function agentRows(
  snapshot: Pick<Snapshot, "lanes" | "agentRows" | "terminalRows">,
): Lane[] {
  if (!snapshot.terminalRows) return snapshot.agentRows ?? snapshot.lanes;
  const rowsByGroup = new Map<string, TerminalRow[]>();
  for (const terminal of snapshot.terminalRows) {
    const rows = rowsByGroup.get(terminal.id);
    if (rows) rows.push(terminal);
    else rowsByGroup.set(terminal.id, [terminal]);
  }
  return snapshot.lanes.flatMap((lane) => {
    const entries = rowsByGroup.get(lane.id) ?? [];
    const rows = entries.map(({ identity, ...terminal }) => ({
      ...lane,
      ...identity,
      ...terminal,
    }));
    const primary = lane.engine && terminalKey(lane.engine);
    if (lane.pane === "" && entries.some((row) => row.rowKey === primary))
      return rows;
    // A root in a tmux pane keeps its pane row beside the terminal Home
    // opens, and an inherited claim can win elsewhere. Either way the
    // physical scope stays under its own key without making an empty
    // fallback a retained terminal row.
    if (lane.rowKey === undefined) return [lane, ...rows];
    const { rowKey: _key, engine: _engine, ...base } = lane;
    return [base, ...rows];
  });
}

/**
 * The procfs facts hc's detail proof checks before it shows a terminal: the
 * claimant sits on the claimed terminal's tty and its group holds that tty's
 * foreground. An unknown tty services nothing.
 */
const servicesTerminal = (p: Proc, tty: number | undefined): boolean =>
  tty !== undefined &&
  tty > 0 &&
  p.tty === tty &&
  p.pgrp !== undefined &&
  p.pgrp === p.tpgid &&
  p.state !== "Z";

/** Members in the order `scopeMain` ranks them: oldest first, then PID. */
const byAge = (a: Proc, b: Proc): number => a.start - b.start || a.pid - b.pid;

function engineClaim(
  agent: Proc,
  c: CollectionConfig,
): LaneEngineTerminal | undefined {
  return paneName(agent, c) === "" && paneSocket(agent) === ""
    ? managedTerminal(agent.env)
    : undefined;
}

interface ScopeSelection {
  /** The agent Home names, and the environment its account is read from. */
  home: ReturnType<typeof accountSource>;
  /** Each terminal a member claims, held by the claimant that can show it. */
  claims: Map<string, { agent: Proc; terminal: LaneEngineTerminal }>;
  /** The terminal Home opens, when this scope keeps it. */
  homeKey?: string;
}

/**
 * Who Home names and who holds each Herdr terminal, settled together so
 * Home's name and its open action point at one agent. Nested launches can
 * inherit one claim; the claimant hc can show wins, then the agent Home would
 * name, then the lowest PID. `ordered` is the scope's members by `byAge`:
 * the kernel's listing order decides nothing.
 */
function scopeSelection(
  main: Proc | undefined,
  ordered: Proc[],
  c: CollectionConfig,
): ScopeSelection {
  const named = accountSource(main, ordered);
  const preferred = named?.agent;
  const carried = new Map<
    Proc,
    { key: string; terminal: LaneEngineTerminal }
  >();
  for (const p of ordered) {
    const terminal = engineClaim(p, c);
    if (terminal) carried.set(p, { key: terminalKey(terminal), terminal });
  }
  // A nested agent on a PTY of its own inherits the claim but not the tty.
  // The outermost carrier on a tty was started in the claimed terminal, so its
  // tty is that terminal's; a nested carrier always starts after the one above
  // it. A detached carrier holds no tty and says nothing about the terminal's.
  const terminalTty = new Map<string, number>();
  const byPid = new Map(ordered.map((p) => [p.pid, p]));
  for (const [p, { key }] of carried) {
    if (terminalTty.has(key) || p.tty === undefined || p.tty <= 0) continue;
    const parent = byPid.get(p.ppid);
    if (parent && carried.get(parent)?.key === key) continue;
    terminalTty.set(key, p.tty);
  }
  const outranks = (agent: Proc, held: Proc, key: string) => {
    const tty = terminalTty.get(key);
    const serves = servicesTerminal(agent, tty);
    if (serves !== servicesTerminal(held, tty)) return serves;
    if ((agent === preferred) !== (held === preferred))
      return agent === preferred;
    return agent.pid < held.pid;
  };
  const claims: ScopeSelection["claims"] = new Map();
  for (const [agent, { key, terminal }] of carried) {
    if (!agent.tool) continue;
    const held = claims.get(key);
    if (!held || outranks(agent, held.agent, key))
      claims.set(key, { agent, terminal });
  }
  const own = preferred?.tool ? carried.get(preferred) : undefined;
  if (!own) return { home: named, claims };
  const claimant = claims.get(own.key)?.agent;
  return {
    home:
      claimant && claimant !== preferred
        ? accountSource(claimant, ordered)
        : named,
    claims,
    homeKey: own.key,
  };
}

function identityDifferences<T extends LaneIdentity>(
  base: T,
  next: T,
): Partial<T> {
  const differences: Partial<T> = {};
  for (const key in next) {
    if (next[key] !== base[key]) differences[key] = next[key];
  }
  return differences;
}

export function laneProjection(
  groups: Group[],
  procs: Proc[],
  c: CollectionConfig,
  cores = 0,
  /**
   * What one tmux read gave for the whole sample: every pane the server holds,
   * which server that was, and which pane vsys draws in. The three arrive
   * together because they are only meaningful together — a handle resolves
   * against the server it came from, and vsys's own pane is one of that
   * server's. Absent when no server answered.
   */
  tmux?: PaneSet,
  /** What the sample's probes found, which decides whether agents escape. */
  capabilities: Capability[] = [],
  processRead: ProcessRead = "complete",
): { lanes: Lane[]; terminalRows?: TerminalRow[] } {
  /** Every pane the read gave. Empty when no read answered. */
  const panes = tmux?.byId ?? new Map<string, PaneAddress>();
  /**
   * The server those panes came from. Empty means vsys does not know which
   * server it read, and an unknown boundary is not one to refuse at.
   */
  const socket = tmux?.socket ?? "";
  const own = tmux?.own ?? "";
  const result: Lane[] = [];
  const projected = new Map<string, { row: TerminalRow; home?: Lane }>();
  const compared = sliceCompared(capabilities);
  // An escaped agent is worth a lane, and so is every agent where there is no
  // slice to watch them in: each one is shown with its own group.
  const agentLane = (p: Proc) =>
    escaped(p, c, capabilities) || (!compared && p.tool !== null);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const descendants = (group: Group) =>
    groups.filter(
      (g) =>
        group.path === "." ||
        g.path === group.path ||
        g.path.startsWith(`${group.path}/`),
    );
  const groupMembers = (group: Group) => {
    const pids = new Set(descendants(group).flatMap((g) => g.pids));
    const members: Proc[] = [];
    for (const pid of pids) {
      const p = byPid.get(pid);
      if (
        p &&
        (!group.kernelPath ||
          group.kernelPath === "/" ||
          p.group === group.kernelPath ||
          p.group.startsWith(`${group.kernelPath}/`))
      )
        members.push(p);
    }
    return members;
  };
  const candidates: { id: string; members: Proc[]; group?: Group }[] = [];
  for (const group of groups.filter((g) => g.name.endsWith(".scope"))) {
    const members = groupMembers(group);
    if (
      c.watchedSlices.some((s) => inSlice(group.path, s)) ||
      dangerousCap(group, groups, c.memoryFloor) ||
      members.some(agentLane)
    )
      candidates.push({ id: group.path, members, group });
  }
  const scoped = new Set(
    candidates.flatMap((candidate) => candidate.members.map((p) => p.pid)),
  );
  for (const proc of procs.filter((p) => agentLane(p) && !scoped.has(p.pid))) {
    if (candidates.some((candidate) => candidate.id === proc.group)) continue;
    const group = groups.find(
      (g) => (g.kernelPath ?? `/${g.path}`) === proc.group,
    );
    candidates.push({
      id: proc.group,
      group,
      members: procs.filter(
        (p) =>
          p.group === proc.group ||
          (group &&
            (proc.group === "/" || p.group.startsWith(`${proc.group}/`))),
      ),
    });
  }
  // The nearest lane owns a process, regardless of collection order. Group
  // counters remain cgroup readings and are not divided between lane owners.
  const owners = new Map<number, (typeof candidates)[number]>();
  for (const candidate of candidates)
    for (const p of candidate.members) {
      const previous = owners.get(p.pid);
      const path = candidate.group?.kernelPath ?? candidate.id;
      const priorPath = previous?.group?.kernelPath ?? previous?.id ?? "";
      if (!previous || path.length > priorPath.length)
        owners.set(p.pid, candidate);
    }
  function identity(
    id: string,
    main: Proc | undefined,
    source: ReturnType<typeof accountSource>,
    group?: Group,
  ): LaneIdentity {
    const tool = source?.agent.tool ?? "";
    const cwd = main?.cwd ?? "";
    const branch = main?.branch ?? "";
    const derived =
      c.laneNaming === "branch"
        ? branch
        : c.laneNaming === "env"
          ? main?.env[c.laneEnv]
          : basename(cwd);
    const account = accountName(
      source?.environment,
      c,
      tool || source?.agent.unconfirmedTool || "",
    );
    const pane = paneName(main, c);
    const mine = paneSocket(main);
    /**
     * What the lane says about its tmux server, against the one vsys read.
     * Naming no server is its own state, neither a match nor a boundary:
     * `elsewhere` refuses only a server known to differ or known to have
     * stopped, and the own-pane mark below asks only that the lane is not on
     * one.
     */
    const relation =
      socket === "" || mine === ""
        ? "unknown"
        : mine === socket
          ? "same"
          : "other";
    const theirs = serverFields(mine);
    // tmux keeps the `TMUX` it exported, so a process that outlived its
    // server still names it, and so does a child it starts after the server
    // stopped. One server listens on a path, so a path vsys's own server
    // holds under another pid names a server that has stopped. Elsewhere the
    // pid's holder decides, whatever else the read missed: it is the server
    // only if it is a tmux server that started no later than this process,
    // which inherited the `TMUX`; any other holder is the pid reused. Only a
    // complete read can show the pid held by nothing.
    const holder = byPid.get(theirs.pid);
    const server: Lane["server"] =
      mine === ""
        ? "unknown"
        : relation === "same"
          ? "running"
          : relation === "other" &&
              theirs.socket === serverFields(socket).socket
            ? "stopped"
            : holder
              ? holder.comm === serverComm && main && holder.start <= main.start
                ? "running"
                : "stopped"
              : processRead === "complete"
                ? "stopped"
                : "unknown";
    const elsewhere = relation === "other" || server === "stopped";
    // `TMUX_PANE` alone, never the configured list, which holds whatever
    // target the reader chose: a handle compares to a handle.
    const handle = firstEnv(main, ["TMUX_PANE"]);
    const self = ownPaneMark(pane, own, elsewhere, panes, handle);
    const title = windowTitle(main, c);
    return {
      // No pane part: `%9` is a server-global tmux handle, not a name, and a
      // reader cannot tell which window it belongs to. It stays on the lane as
      // the handle it is. Nothing is appended to make a name unique either:
      // an id that appears on some rows and not others reads as arbitrary, so
      // the process id is a column of its own on every row instead.
      name:
        laneName({ account, tool, title, workspace: derived || null }, [
          ...c.laneNameParts,
        ]) ||
        derived ||
        (group ? unitLabel(group.name) : "") ||
        (main ? programName(main) : "") ||
        id,
      account,
      pane,
      // A raw handle remains the action target. A configured address already
      // names the target and needs no handle-map lookup; only the server can
      // supply its window name.
      address: elsewhere
        ? ""
        : isPaneId(pane)
          ? (panes.get(pane)?.address ?? "")
          : pane,
      window: elsewhere
        ? ""
        : isPaneId(pane)
          ? (panes.get(pane)?.window ?? "")
          : "",
      /**
       * The pane belongs to a tmux server this vsys is not talking to. `%9` is
       * unique per server, so the one this vsys read holds a `%9` of its own
       * and reading or switching to it would reach a stranger's pane. Refused
       * when both servers are known and differ, or when the lane's own server
       * has stopped and its `%9` names nothing it holds: an unknown one is not
       * a boundary vsys can see, and the only route to a handle with no server
       * is a reader setting it themselves.
       */
      elsewhere,
      server,
      self,
      title,
      cwd,
      branch,
      tool,
      ...jobserver(main, c.jobserverEnv),
    };
  }

  function lane(id: string, members: Proc[], group?: Group) {
    if (!members.length && !group) return;
    const memberIndex = new Map(members.map((p) => [p.pid, p]));
    // A group whose every reported pid was read is whole, whatever else the
    // walk missed. A pid missing from a complete walk exited between the reads.
    const complete =
      processRead === "complete" ||
      (group !== undefined &&
        descendants(group).every((g) => g.pids.every((pid) => byPid.has(pid))));
    const ordered = members.toSorted(byAge);
    const main =
      scopeMain(group ? group.pids : members.map((p) => p.pid), memberIndex) ??
      ordered.find((p) => p.tool) ??
      ordered[0];
    const selection = scopeSelection(main, ordered, c);
    const cgroup = group?.path ?? main?.group ?? id;
    const cpu =
      group?.cpuPercent ??
      (complete &&
      members.length > 0 &&
      members.every((p) => p.cpuPercent !== null)
        ? members.reduce((n, p) => n + (p.cpuPercent ?? 0), 0)
        : null);
    const builds: Record<string, number> = {};
    for (const p of members)
      if (p.build) builds[p.build] = (builds[p.build] ?? 0) + 1;
    // A group-less lane's `cgroup` is the process's absolute kernel path, not
    // one of vsys's own root-relative group paths, so effectiveMax() needs
    // the group that absolute path resolves to first.
    const capsGroup =
      group ?? (main ? coveringGroup(groups, main.group) : null);
    const caps = capsGroup
      ? effectiveMax(groups, capsGroup.path)
      : { max: null, known: false };
    const ioPressure = group?.pressure.io?.some ?? null;
    const memoryPressure = group?.pressure.memory?.some ?? null;
    const row: Lane = {
      id,
      ...identity(id, main, selection.home, group),
      cgroup,
      mainPid: main?.pid ?? 0,
      pids: members.map((p) => p.pid),
      cpu,
      cpuShare: cpu === null || cores <= 0 ? null : cpu / cores,
      pressure: group?.pressure.cpu?.some ?? null,
      memoryPressure,
      ioPressure,
      rss:
        complete && members.length
          ? members.reduce((n, p) => n + p.rss, 0)
          : null,
      cache: group?.cache ?? null,
      swap:
        group?.swap ??
        (complete && members.length > 0 && members.every((p) => p.swap !== null)
          ? members.reduce((n, p) => n + (p.swap ?? 0), 0)
          : null),
      readRate: group?.readRate ?? null,
      writeRate: group?.writeRate ?? null,
      tasks:
        group?.tasks ??
        (complete && members.length
          ? members.reduce((n, p) => n + p.threads, 0)
          : null),
      rustc: complete ? (builds.rustc ?? 0) : null,
      cargo: complete ? (builds.cargo ?? 0) : null,
      tests: complete ? (builds.test ?? 0) : null,
      builds: complete ? builds : null,
      linkers: complete
        ? members.filter((p) => c.linkerNames.includes(p.build ?? "")).length
        : null,
      sccache: complete
        ? members.filter((p) =>
            c.sccacheNames.includes(basename(p.command[0] ?? p.comm)),
          ).length
        : null,
      memoryMax: caps.max,
      memoryMaxKnown: caps.known,
      cpuWeight: group?.weight ?? null,
      age:
        complete && members.length
          ? Math.max(0, ...members.map((p) => p.age))
          : null,
      // A member the sample did not read may be the one blocked or running,
      // and a scope whose members went unread is not empty.
      state: !complete
        ? "unknown"
        : members.some((p) => p.state === "D")
          ? "blocked"
          : members.some((p) => p.state === "R")
            ? "running"
            : members.length
              ? "sleeping"
              : "empty",
      blocked: complete ? members.filter((p) => p.state === "D").length : null,
      blockedOn: blockedOn(ioPressure, memoryPressure),
      unconfined: members.some((p) => escaped(p, c, capabilities)),
      dangerous: capsGroup
        ? dangerousCap(capsGroup, groups, c.memoryFloor)
        : false,
    };
    return { row, selection };
  }
  for (const candidate of candidates) {
    const members = candidate.members.filter(
      (p) => owners.get(p.pid) === candidate,
    );
    const physical = lane(candidate.id, members, candidate.group);
    if (!physical) continue;
    const { row: base, selection } = physical;
    result.push(base);
    for (const [key, { agent, terminal }] of selection.claims) {
      // Across scopes the earlier scope id keeps a shared claim.
      const previous = projected.get(key)?.row;
      if (previous && previous.id < base.id) continue;
      const selected = identity(
        base.id,
        agent,
        accountSource(agent, members),
        candidate.group,
      );
      projected.set(key, {
        row: {
          id: base.id,
          engine: terminal,
          rowKey: key,
          mainPid: agent.pid,
          identity: identityDifferences(base, selected),
        },
        home: key === selection.homeKey ? base : undefined,
      });
    }
  }
  const terminalRows: TerminalRow[] = [];
  for (const { row, home } of projected.values()) {
    terminalRows.push(row);
    if (home) {
      home.engine = row.engine;
      home.rowKey = row.rowKey;
    }
  }
  return terminalRows.length
    ? { lanes: result, terminalRows }
    : { lanes: result };
}

export function lanes(...args: Parameters<typeof laneProjection>): Lane[] {
  return laneProjection(...args).lanes;
}
/** Parent IDs can disappear between samples; cycles terminate explicitly. */
export function parentChain(proc: Proc, all: Proc[]): Proc[] {
  return [...processAncestors(proc, new Map(all.map((p) => [p.pid, p])))];
}
/** Ancestor paths keep each subtree contiguous even after PID reuse. */
export function processTree(procs: Proc[]): { proc: Proc; depth: number }[] {
  return procs
    .map((proc) => ({
      proc,
      chain: [...parentChain(proc, procs).reverse(), proc],
    }))
    .sort((a, b) => {
      for (const [i, left] of a.chain.entries()) {
        const right = b.chain[i];
        if (right === undefined) break;
        if (left.pid !== right.pid)
          return left.start - right.start || left.pid - right.pid;
      }
      return a.chain.length - b.chain.length;
    })
    .map(({ proc, chain }) => ({ proc, depth: chain.length - 1 }));
}
/**
 * The resource a lane stalls on most, and that stall. A lane stored before a
 * pressure was read carries none for it, so only numbers compete.
 */
export function worstPressure(
  lane: Lane,
): { resource: "cpu" | "memory" | "io"; some: number } | null {
  const waits = [
    { resource: "cpu", some: lane.pressure },
    { resource: "memory", some: lane.memoryPressure },
    { resource: "io", some: lane.ioPressure },
  ] as const;
  let worst: { resource: "cpu" | "memory" | "io"; some: number } | null = null;
  for (const { resource, some } of waits)
    if (typeof some === "number" && (worst === null || some > worst.some))
      worst = { resource, some };
  return worst;
}
/** Agents colouring considers every resource while its pressure column shows CPU. */
export function lanePressure(lane: Lane): number | null {
  return worstPressure(lane)?.some ?? null;
}
