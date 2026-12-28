import { compileOrLink } from "../collect/builds";
import type { CollectionConfig } from "../collect/settings";
import type { Config } from "../config/config";
import { damageCounts, integrities } from "./integrity";
import {
  coveringGroup,
  escaped,
  inSlice,
  sliceCompared,
  standIn,
  standInLane,
  worstPressure,
} from "./lanes";
import { laneText, unitLabel } from "./naming";
import type {
  Group,
  Lane,
  Proc,
  ScratchRoot,
  Service,
  Snapshot,
  Volume,
} from "./types";

export type Level = "ok" | "warn" | "danger";
/** Every cause is detected once. The verdict, the meters and the cards read it. */
export type CauseId =
  | "unconfined"
  | "read-only"
  | "damaged-files"
  | "new-errors"
  | "device-errors"
  | "disk"
  | "desktop-swap"
  | "free-space"
  | "memory-cap"
  | "stalls"
  | "system-memory"
  | "system-cpu"
  | "service-cpu"
  | "memory-high"
  | "scrub"
  | "unchecked"
  | "integrity-unknown"
  | "scratch"
  | "unconfirmed-tool";
/**
 * The order that breaks a tie between two causes of one severity, worst first.
 * The ladder sorts by it, and anything ranking a cause the ladder is not
 * currently reporting reads the same table rather than a live position. The
 * record covers the union, so a new cause cannot be added without a rank.
 */
export const causeOrder: Record<CauseId, number> = {
  unconfined: 0,
  "read-only": 1,
  "damaged-files": 2,
  "new-errors": 3,
  "device-errors": 4,
  disk: 5,
  "desktop-swap": 6,
  "free-space": 7,
  "memory-cap": 8,
  stalls: 9,
  "system-memory": 10,
  "system-cpu": 11,
  "service-cpu": 12,
  "memory-high": 13,
  scrub: 14,
  unchecked: 15,
  "integrity-unknown": 16,
  "unconfirmed-tool": 17,
  scratch: 18,
};
export function causeRank(id: CauseId): number {
  return causeOrder[id];
}
/**
 * How a cause's evidence behaves between samples. A `level` cause is a reading
 * that stays while the condition does, so it must hold before it alerts and a
 * value crossing a threshold for one sample records nothing. An `event` cause
 * is evidence that is itself a change: a counter delta is non-zero for exactly
 * the one sample after the increment, so a hold would drop every one of them.
 * The record covers the union, so a new cause cannot be added without saying
 * which it is.
 */
export const causeEvidence: Record<CauseId, "level" | "event"> = {
  unconfined: "level",
  "read-only": "level",
  "damaged-files": "level",
  "new-errors": "level",
  "device-errors": "event",
  disk: "level",
  "desktop-swap": "level",
  "free-space": "level",
  "memory-cap": "level",
  stalls: "level",
  "system-memory": "level",
  "system-cpu": "level",
  // An hour's average moves slowly, so the hold never drops a real one.
  "service-cpu": "level",
  "memory-high": "level",
  // A report stays on disk until the next check replaces it, so the hold
  // delays its alert and never drops it, and a report that failed to read
  // once does not open an alert on its own.
  scrub: "level",
  unchecked: "level",
  "integrity-unknown": "level",
  scratch: "level",
  "unconfirmed-tool": "level",
};
/**
 * Where a cause points the reader. This is not a subject: a cause about a
 * machine-wide stall names the scope worth opening without claiming that scope
 * is one of the things that went wrong. Nothing here ever becomes an alert.
 */
export type CauseAt =
  | { kind: "lane"; id: string }
  | { kind: "group"; path: string }
  | { kind: "path"; path: string };
/** Keep each damaged filesystem’s counts separate. A remembered check has no address data, so its unknown counts must not erase another filesystem’s readable counts. */
export interface DamageFigures {
  files: number | null;
  unnamed: number | null;
  blocks: number | null;
}
/** A lane or the text naming another consumer. */
export type Consumer = Lane | string;
export function consumerText(consumer: Consumer): string {
  return typeof consumer === "string" ? consumer : laneText(consumer);
}
type Wait = { lane: Lane; resource: "cpu" | "memory" | "io"; some: number };
export interface Cause {
  id: CauseId;
  level: Level;
  /**
   * What this cause is about: the lanes, groups and paths it affects, in the
   * order to show them. Each one becomes its own alert with its own duration,
   * so two escaped lanes are two alerts. A row put here to make a card open on
   * it opens an alert for it too, and the counts a reader watches on Home and
   * on Timeline rise for something that never went wrong. Use `at` for that.
   */
  lanes: Lane[];
  /** Only waits assigned to this cause. A disk writer can be a subject alone. */
  waits: Wait[];
  /** The qualifying agents in each escaped lane, in lane order. */
  escapes: { lane: Lane; procs: Proc[] }[];
  /** A system service is a cgroup outside the watched tree, so it sits here. */
  groups: (Group | Service)[];
  paths: string[];
  /**
   * Processes this cause is about that named no lane and no group, because
   * becoming one is exactly what the cause says did not happen.
   */
  procs: Proc[];
  /** Where the card lands, when that row is not one of the subjects above. */
  at?: CauseAt;
  /** The single biggest consumer behind the cause, empty when there is none. */
  consumer: Consumer;
  /** The numbers behind the cause. Formatting belongs to the UI. */
  values: Record<string, number | null>;
  /**
   * The damaged-files cause's own per-filesystem figures, one per entry of
   * `paths` in the same order. Every other cause leaves this empty.
   */
  damage: DamageFigures[];
  /** Housekeeping causes are cards but never the verdict for the machine. */
  verdictWorthy: boolean;
}
export interface Meter {
  id: "cpu" | "memory" | "disk" | "builds";
  level: Level;
  consumer: Consumer;
  /** The scope holding swap, named only while the desktop is swapped out. */
  holder?: Consumer;
  values: Record<string, number | null>;
}
export function escapedAgent(
  p: Proc,
  s: Snapshot,
  c: CollectionConfig,
): boolean {
  return p.age >= c.pressureHoldSeconds && escaped(p, c, s.capabilities);
}
function escapedWorkers(s: Snapshot, c: Config): Cause["escapes"] {
  const lanes = s.lanes.filter((lane) => lane.unconfined);
  if (!lanes.length) return [];
  const byPid = new Map(s.procs.map((p) => [p.pid, p]));
  const escapes: Cause["escapes"] = [];
  for (const lane of lanes) {
    const procs: Proc[] = [];
    let retained = false;
    for (const pid of lane.pids) {
      const proc = byPid.get(pid);
      if (!proc) continue;
      retained = true;
      if (escapedAgent(proc, s, c)) procs.push(proc);
    }
    // Older snapshots can retain a lane's escape and age without its members.
    if (
      procs.length ||
      (!retained && lane.age !== null && lane.age >= c.pressureHoldSeconds)
    )
      escapes.push({ lane, procs });
  }
  return escapes;
}
function covers(group: Group, path: string): boolean {
  return (
    group.path === "." ||
    group.path === path ||
    path.startsWith(`${group.path}/`)
  );
}
/** Cgroup counters include descendants, so only outer groups contribute. */
function groupRoots(groups: Group[]): Group[] {
  return groups.filter(
    (g) => !groups.some((parent) => parent !== g && covers(parent, g.path)),
  );
}
/** A slice name can appear at more than one path; nested copies are not summed. */
export function sliceRoots(groups: Group[], name: string): Group[] {
  return groupRoots(groups.filter((g) => g.name === name));
}
/** A slice total is unknown unless every root reports the counter. */
export function sliceSum(
  groups: Group[],
  name: string,
  pick: (g: Group) => number | null,
): number | null {
  const roots = sliceRoots(groups, name);
  return roots.length && roots.every((g) => pick(g) !== null)
    ? roots.reduce((sum, g) => sum + (pick(g) ?? 0), 0)
    : null;
}
/**
 * Whether the sample read every cgroup under the root. A directory or group
 * read that failed there leaves out the groups it would have found, so a
 * slice the sample holds no root of is known to be absent only when this holds.
 */
export function groupsComplete(
  s: Pick<Snapshot, "errors">,
  root: string,
): boolean {
  const base = root.replace(/\/+$/, "");
  return !s.errors.some(
    (e) => e.source === base || e.source.startsWith(`${base}/`),
  );
}
/** A lane running a configured agent tool, the one definition of "agent lane". */
export function agentLanes(lanes: Lane[]): Lane[] {
  return lanes.filter((l) => l.tool !== "");
}
/**
 * What agents use of one reading. Where the agent slice is compared it holds
 * every agent, so its own counter is the total. Where the probe found no slice
 * measured agent groups contribute once per subtree. Uncovered lanes contribute
 * their own process sums, and an uncovered unknown keeps the total unknown.
 * A process the sample could not read may
 * have been an agent, so any such process leaves the total unknown rather than
 * short by an agent nobody can see.
 */
export function agentTotal(
  s: Snapshot,
  c: Pick<CollectionConfig, "agentSlice" | "procRoot">,
  reading: "cpu" | "cache",
): number | null {
  if (sliceCompared(s.capabilities))
    return sliceSum(s.groups, c.agentSlice, (g) =>
      reading === "cpu" ? g.cpuPercent : g.cache,
    );
  if (!processesComplete(s)) return null;
  const agents = agentLanes(s.lanes);
  const groups = new Map(s.groups.map((g) => [g.path, g]));
  const pick = (g: Group) => (reading === "cpu" ? g.cpuPercent : g.cache);
  const paths = new Set(agents.map((l) => l.cgroup));
  const measured = groupRoots(
    s.groups.filter((g) => paths.has(g.path) && pick(g) !== null),
  );
  const uncovered = agents.filter((l) => {
    const group = groups.get(l.cgroup) ?? coveringGroup(s.groups, l.cgroup);
    return !group || !measured.some((root) => covers(root, group.path));
  });
  return uncovered.every((l) => l[reading] !== null)
    ? measured.reduce((sum, g) => sum + (pick(g) ?? 0), 0) +
        uncovered.reduce((sum, l) => sum + (l[reading] ?? 0), 0)
    : null;
}
/** The scope that wrote most since the previous sample, never its parent slice. */
export function topWriter(groups: Group[]): Group | undefined {
  return groups
    .filter((g) => g.name.endsWith(".scope") && g.writeRate !== null)
    .sort((a, b) => (b.writeRate ?? 0) - (a.writeRate ?? 0))[0];
}
/** The desktop scope holding the most swap, which is what the person feels. */
export function topSwapHolder(groups: Group[], c: Config): Group | undefined {
  return groups
    .filter(
      (g) =>
        g.name.endsWith(".scope") &&
        inSlice(g.path, c.desktopSlice) &&
        (g.swap ?? 0) > 0,
    )
    .sort((a, b) => (b.swap ?? 0) - (a.swap ?? 0))[0];
}
export function leastFree(volumes: Volume[]): Volume | undefined {
  return volumes
    .filter((v) => v.free !== null)
    .sort((a, b) => (a.free ?? 0) - (b.free ?? 0))[0];
}
/**
 * Whether the sample read every process. Each count drawn from the process
 * list reads this one answer, and stays unknown when it is false.
 */
export function processesComplete(s: Pick<Snapshot, "processRead">): boolean {
  return s.processRead === "complete";
}
/**
 * Whether the sample read no process at all, as when the read missed its
 * deadline. A process such a sample did not list has not ended, so what the
 * process list raised stays raised through it. An incomplete read is not
 * held this way: on a host whose proc mount hides processes every read is
 * incomplete, and a hold there would never release.
 */
export function processesUnread(s: Pick<Snapshot, "processRead">): boolean {
  return s.processRead === "unknown";
}
/** Compile and link work, machine wide, with linkers counted separately. */
export function buildLoad(
  s: Snapshot,
  c: Config,
): { builds: number | null; linkers: number | null; lanes: number | null } {
  if (!processesComplete(s))
    return { builds: null, linkers: null, lanes: null };
  const building = s.procs.filter((p) =>
    compileOrLink(p.build, c.compilerNames, c.linkerNames),
  );
  return {
    builds: building.length,
    linkers: building.filter((p) => c.linkerNames.includes(p.build ?? ""))
      .length,
    lanes: new Set(building.map((p) => p.group)).size,
  };
}
/** Linkers inside one lane, matched through the lane's own process list. */
export function laneLinkers(s: Snapshot, lane: Lane, c: Config): number | null {
  if (lane.builds === null) return null;
  const members = new Set(lane.pids);
  return s.procs.filter(
    (p) => members.has(p.pid) && c.linkerNames.includes(p.build ?? ""),
  ).length;
}
/** A scope's lane when it has one, otherwise the decoded unit name. */
export function consumerOf(
  group: Pick<Group, "path" | "name"> | undefined,
  s: Snapshot,
): Consumer {
  if (!group) return "";
  return s.lanes.find((l) => l.id === group.path) ?? unitLabel(group.name);
}
/** `consumerOf()` written as text by `consumerText()`. */
export function consumerName(
  group: Pick<Group, "path" | "name"> | undefined,
  s: Snapshot,
): string {
  return consumerText(consumerOf(group, s));
}
function busiest(lanes: Lane[]): Lane | undefined {
  return [...lanes].sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0))[0];
}
/**
 * How one cause stands on one subject this sample: its input read over the
 * threshold, read under it, or not read at all. A cause that is absent and a
 * cause that could not be judged look alike on the ladder, which raises
 * neither, so anything that acts on a cause going away reads this instead.
 */
type Judged = "fired" | "absent" | "unjudged";
/**
 * Fired when any reading taken crosses, since an unread one cannot undo it.
 * Otherwise a reading not taken might have crossed, so the cause is unjudged.
 */
function judge(
  readings: readonly (number | null)[],
  fires: (n: number) => boolean,
): Judged {
  if (readings.some((n) => n !== null && fires(n))) return "fired";
  return readings.includes(null) ? "unjudged" : "absent";
}
interface Judgment<T> {
  subject: T;
  judged: Judged;
}
/** Sharing a core can cause CPU waits while other cores sit idle. */
export function cpuJudgment(s: Snapshot, threshold: number): Judged {
  const minute = s.system.load?.[0];
  const pressure = s.system.pressure.cpu?.some;
  if (minute === undefined || !Number.isFinite(minute) || pressure == null)
    return "unjudged";
  return minute >= s.system.cores && pressure > threshold ? "fired" : "absent";
}
function stallJudgment(lane: Lane, cpu: Judged, c: Config) {
  const pressure = cpu === "fired" ? lane.pressure : null;
  const wait = worstPressure({ ...lane, pressure });
  if (wait && wait.some > c.pressureAmber)
    return {
      subject: lane,
      judged: "fired" as const,
      wait: { lane, ...wait },
      suppressedCpu: false,
    };
  const unread =
    lane.memoryPressure === null ||
    lane.ioPressure === null ||
    lane.pressure === null ||
    (cpu === "unjudged" && lane.pressure > c.pressureAmber);
  const judged: Judged = unread ? "unjudged" : "absent";
  const suppressedCpu =
    cpu === "absent" &&
    lane.pressure !== null &&
    lane.pressure > c.pressureAmber;
  return { subject: lane, judged, wait: null, suppressedCpu };
}
/** A suppressed wait gets a null summary entry only in the absence of a stall. */
export function suppressedCpuWait(s: Snapshot, c: Config): boolean {
  const cpu = cpuJudgment(s, c.pressureAmber);
  let suppressed = false;
  for (const lane of s.lanes) {
    const result = stallJudgment(lane, cpu, c);
    if (result.wait) return false;
    if (result.suppressedCpu) suppressed = true;
  }
  return suppressed;
}
/**
 * Working memory, the figure the warden judges by under
 * `docs/architecture/warden.md`: `memory.current` less the clean inactive file
 * cache, which the kernel drops before it throttles a group past
 * `memory.high`.
 */
export function workingMemory(group: Group): number | null {
  const stat = group.fileStat;
  if (group.memory === null || stat === null) return null;
  // memory.current and memory.stat are read at different moments.
  return Math.max(
    0,
    group.memory -
      Math.max(0, stat.inactiveFile - stat.fileDirty - stat.fileWriteback),
  );
}
/**
 * How memory-high stands on one group, with the figures it fired on, or
 * `warden` where the warden's own warning stands in for vsys's judgment.
 */
export type MemoryHigh =
  | { judged: "fired"; working: number; high: number }
  | { judged: "absent" | "unjudged" }
  | { judged: "warden" };
/**
 * An unread limit cannot clear an alert; a measured unlimited limit can. A
 * lane scope the warden's fresh status warns is near its memory limit carries
 * the warden's warning, so vsys judges no threshold there: every reader shows
 * that warning credited to the warden, and the summary leaves it to the
 * warden's own item. vsys judges every other group, the agent slice included,
 * since the warden decides when it warns and vsys copies none of it.
 */
export function memoryHighJudgment(
  group: Group,
  s: Pick<Snapshot, "wardenNearLimits">,
): MemoryHigh {
  if (
    s.wardenNearLimits?.some(
      (warning) =>
        warning.kernelPath === group.kernelPath &&
        warning.near.includes("memory"),
    )
  )
    return { judged: "warden" };
  const high = group.high;
  if (!group.highRead) return { judged: "unjudged" };
  if (high === null) return { judged: "absent" };
  const working = workingMemory(group);
  if (working === null) return { judged: "unjudged" };
  return working >= high * 0.9
    ? { judged: "fired", working, high }
    : { judged: "absent" };
}
/**
 * Who reads the ladder. The summary is read beside the warden's own status
 * items, in the bar widget's flyout, so it leaves out the memory warnings the
 * warden gives there; one agent near its limit is one warning in the flyout.
 */
export interface Ladder {
  besideWarden?: boolean;
}
/**
 * `memoryHighJudgment()` for every group, the warden's warning fired, or left
 * out beside the warden.
 */
function memoryHighJudgments(
  s: Pick<Snapshot, "groups" | "wardenNearLimits">,
  { besideWarden = false }: Ladder,
): Judgment<Group>[] {
  return s.groups.flatMap((group) => {
    const { judged } = memoryHighJudgment(group, s);
    if (judged !== "warden") return [{ subject: group, judged }];
    return besideWarden ? [] : [{ subject: group, judged: "fired" as const }];
  });
}
/** A partial subtotal can prove a crossing, but cannot prove recovery. */
export function scratchJudgments(
  roots: ScratchRoot[],
  quota: number,
): Judgment<ScratchRoot>[] {
  return roots.map((root) => ({
    subject: root,
    judged: judge(
      root.error === null ? [root.bytes] : [root.bytes, null],
      (n) => n > quota,
    ),
  }));
}
/** The causes judged on one host reading, so an unread one covers every subject. */
const hostCauses = [
  "disk",
  "desktop-swap",
  "system-memory",
  "system-cpu",
] as const satisfies readonly CauseId[];
type HostCause = (typeof hostCauses)[number];
/**
 * The one pass over every reading a cause can fail to take. `causes()` raises
 * what fired and `unjudged()` reports what could not be read, so the two can
 * never disagree about which reading decided a cause.
 */
interface Judgments {
  io: number | null;
  cpu: number | null;
  memory: number | null;
  swap: number | null;
  writer: Group | undefined;
  host: Record<HostCause, Judged>;
  stalls: ReturnType<typeof stallJudgment>[];
  "memory-high": Judgment<Group>[];
  "free-space": Judgment<Volume>[];
  scratch: Judgment<ScratchRoot>[];
  "service-cpu": Judgment<Service>[];
}
function judgments(s: Snapshot, c: Config, ladder: Ladder = {}): Judgments {
  const io = s.system.pressure.io?.some ?? null;
  const cpu = s.system.pressure.cpu?.some ?? null;
  const cpuWait = cpuJudgment(s, c.pressureAmber);
  const memory = s.system.pressure.memory?.some ?? null;
  const swap = sliceSum(s.groups, c.desktopSlice, (g) => g.swap);
  const writer = topWriter(s.groups);
  return {
    io,
    cpu,
    memory,
    swap,
    writer,
    host: {
      disk: judge([io], (n) => n > c.pressureAmber && writer !== undefined),
      // A slice the sample holds no root of has no swap left to judge: it is
      // gone, not unread. A root is matched by name, so one the cgroup root
      // points at, at path ".", counts.
      "desktop-swap": sliceRoots(s.groups, c.desktopSlice).length
        ? judge([swap], (n) => n > c.swapFloor)
        : "absent",
      "system-memory": judge([memory], (n) => n > c.pressureRed),
      "system-cpu": cpuJudgment(s, c.pressureRed),
    },
    stalls: s.lanes.map((lane) => stallJudgment(lane, cpuWait, c)),
    "memory-high": memoryHighJudgments(s, ladder),
    "free-space": s.storage.volumes.map((volume) => ({
      subject: volume,
      judged: judge([volume.free], (n) => n < c.freeFloor),
    })),
    scratch: scratchJudgments(s.storage.scratch, c.scratchQuota),
    // A unit read with no hour behind it yet is not measurable: absent, not
    // unread, so it raises nothing and holds nothing open, whatever the
    // threshold.
    "service-cpu": (s.services ?? []).map((service) => ({
      subject: service,
      judged: !service.read
        ? "unjudged"
        : service.cpuHourPercent === null
          ? "absent"
          : judge([service.cpuHourPercent], (n) => n >= c.serviceCpuPercent),
    })),
  };
}
const where = <T>(rows: Judgment<T>[], judged: Judged): T[] =>
  rows.filter((row) => row.judged === judged).map((row) => row.subject);
/**
 * The subjects each cause could not judge this sample, by the identifier an
 * alert about it carries: the host as the empty id, a lane id, a group path
 * or a storage path. A host cause whose reading failed covers every subject
 * the sample holds, and a lane listed under one is judged by that reading
 * alone. An unread mount list leaves every free-space subject unjudged;
 * a readable list can establish that a filesystem is gone.
 */
export type Unjudged = Partial<Record<CauseId, ReadonlySet<string> | "all">>;
export function unjudged(s: Snapshot, c: Config): Unjudged {
  const j = judgments(s, c);
  const held = [
    "",
    ...s.lanes.map((lane) => lane.id),
    ...s.groups.map((group) => group.path),
  ];
  const subjects: [CauseId, string[]][] = [
    ["stalls", where(j.stalls, "unjudged").map((lane) => lane.id)],
    ["memory-high", where(j["memory-high"], "unjudged").map((g) => g.path)],
    // A dangerous lane fired on a limit it read; any other lane with an unread
    // limit might be under one.
    [
      "memory-cap",
      s.lanes
        .filter((lane) => !lane.dangerous && !lane.memoryMaxKnown)
        .map((lane) => lane.id),
    ],
    ["free-space", where(j["free-space"], "unjudged").map((v) => v.mount)],
    ["scratch", where(j.scratch, "unjudged").map((root) => root.path)],
    ["service-cpu", where(j["service-cpu"], "unjudged").map((u) => u.path)],
  ];
  for (const id of hostCauses)
    if (j.host[id] === "unjudged") subjects.push([id, held]);
  const out: Unjudged = {};
  for (const [id, ids] of subjects) if (ids.length) out[id] = new Set(ids);
  if (s.storage.mountsAvailable === false) out["free-space"] = "all";
  if (s.services === null) out["service-cpu"] = "all";
  // No process was read, so none is known to be confined, and none known to
  // have stopped running an unconfirmed tool.
  if (processesUnread(s)) {
    out.unconfined = "all";
    out["unconfirmed-tool"] = "all";
  }
  return out;
}
/**
 * The ladder of causes, worst first. Every element is an attention card, the
 * first verdict-worthy one is the verdict, and the meters read the same
 * numbers. Severity ranks it, then the impact on the person at the keyboard.
 */
export function causes(s: Snapshot, c: Config, ladder: Ladder = {}): Cause[] {
  const out: Cause[] = [];
  const add = (id: CauseId, level: Level, rest: Partial<Cause>) =>
    out.push({
      id,
      level,
      lanes: [],
      waits: [],
      escapes: [],
      groups: [],
      paths: [],
      procs: [],
      consumer: "",
      values: {},
      damage: [],
      verdictWorthy: true,
      ...rest,
    });
  const j = judgments(s, c, ladder);
  const { io, cpu, memory, swap, writer } = j;
  // A lane stalling on a resource a specific cause reports belongs to that
  // card, so one contention never produces two cards.
  const diskFired = j.host.disk === "fired";
  const cpuFired = j.host["system-cpu"] === "fired";
  const memoryFired = j.host["system-memory"] === "fired";
  const covered = new Set<Wait["resource"]>();
  if (diskFired) covered.add("io");
  if (cpuFired) covered.add("cpu");
  if (memoryFired) covered.add("memory");
  const stalling = j.stalls.flatMap(({ wait }) => (wait ? [wait] : []));
  const owned = (kind: Wait["resource"]) =>
    stalling.filter((wait) => wait.resource === kind);
  const loose = stalling
    .filter((wait) => !covered.has(wait.resource))
    .sort((a, b) => b.some - a.some);
  const escapes = escapedWorkers(s, c);
  const [firstEscaped] = escapes;
  if (firstEscaped)
    add("unconfined", "danger", {
      escapes,
      lanes: escapes.map(({ lane }) => lane),
      consumer: firstEscaped.lane,
      values: { lanes: escapes.length },
    });
  const readOnly = s.storage.volumes.filter((v) => v.readOnly);
  const [firstReadOnly] = readOnly;
  if (firstReadOnly)
    add("read-only", "danger", {
      paths: readOnly.map((v) => v.mount),
      consumer: firstReadOnly.mount,
    });
  // One reading per filesystem, shared by the damage card, the unchecked card
  // and Storage, so the three never disagree about one filesystem's state.
  const filesystems = integrities(s, c);
  const damaged = filesystems.filter((item) => item.state === "damaged");
  const [firstDamaged] = damaged;
  if (firstDamaged) {
    // Each filesystem keeps its own files/unnamed/blocks figures, in `paths`
    // order, rather than being summed into one total: a filesystem whose
    // damage is known only from a remembered check (no address data of its
    // own) must read as unknown on its own account, never erase a readable
    // filesystem's own counts by sharing one all-or-nothing total with it.
    const damage: DamageFigures[] = damaged.map((item) => {
      const n = damageCounts(item);
      return {
        files: n.files,
        unnamed:
          n.unnamed === null || n.unresolved === null
            ? null
            : n.unnamed + n.unresolved,
        blocks: item.blocks,
      };
    });
    add("damaged-files", "danger", {
      paths: damaged.map((item) => item.mounts[0] ?? item.device),
      // The card opens the filesystem's integrity row, which is not one of
      // the mounts it names: the damage belongs to the filesystem.
      at: { kind: "path", path: firstDamaged.id },
      consumer: firstDamaged.mounts[0] ?? firstDamaged.device,
      damage,
      values: { filesystems: damaged.length },
    });
  }
  // An error after the last check remains unchecked damage, whether the counter
  // grew or the kernel logged a failed read.
  const grown = filesystems.filter((item) => item.state === "new-errors");
  const [firstGrown, ...moreGrown] = grown;
  if (firstGrown) {
    // Only an error `integrity()` judged new is named. The card says nothing
    // has read the filesystem since, which an older one, or growth the last
    // check itself accounts for, would contradict.
    add("new-errors", "danger", {
      paths: grown.map((item) => item.mounts[0] ?? item.device),
      at: { kind: "path", path: firstGrown.id },
      consumer: firstGrown.mounts[0] ?? firstGrown.device,
      // One filesystem's numbers describe one filesystem. Naming several and
      // showing the first one's growth would present its count and its ages
      // as the whole cause's.
      values:
        moreGrown.length === 0
          ? {
              filesystems: 1,
              size: firstGrown.growthNew ? firstGrown.errorSize : null,
              since: firstGrown.growthNew ? firstGrown.growthAge : null,
              logged: firstGrown.loggedNew ? firstGrown.loggedAge : null,
              checked: firstGrown.checkAge,
            }
          : {
              filesystems: grown.length,
              size: null,
              since: null,
              logged: null,
              checked: null,
            },
    });
  }
  const failing = s.storage.volumes.filter((v) =>
    Object.values(v.delta).some((n) => n > 0),
  );
  const [firstFailing] = failing;
  if (firstFailing)
    add("device-errors", "danger", {
      paths: failing.map((v) => v.mount),
      consumer: firstFailing.device,
    });
  if (diskFired && writer) {
    const lane = s.lanes.find((l) => l.id === writer.path);
    const waits = owned("io");
    const stalled = waits
      .map((wait) => wait.lane)
      .filter((l) => l.id !== lane?.id);
    add("disk", io !== null && io > c.pressureRed ? "danger" : "warn", {
      waits,
      lanes: [...(lane ? [lane] : []), ...stalled],
      groups: [writer],
      consumer: consumerOf(writer, s),
      values: {
        some: io,
        full: s.system.pressure.io?.full ?? null,
        writeRate: writer.writeRate,
        linkers: lane ? laneLinkers(s, lane, c) : 0,
        stalling: stalled.length,
      },
    });
  }
  /** The swap cause is about the top holder; the reclaim cause only points to it. Keep that distinction so a changing top holder cannot create a second alert for something that did not stall. */
  const swapHolder = topSwapHolder(s.groups, c);
  const swapConsumer = consumerOf(swapHolder, s);
  const holderAt: CauseAt | undefined = swapHolder
    ? { kind: "group", path: swapHolder.path }
    : undefined;
  if (j.host["desktop-swap"] === "fired")
    add("desktop-swap", "danger", {
      groups: swapHolder ? [swapHolder] : [],
      consumer: swapConsumer,
      values: {
        swap,
        holder: swapHolder?.swap ?? null,
        cache: agentTotal(s, c, "cache"),
      },
    });
  const low = where(j["free-space"], "fired");
  const free = leastFree(low);
  if (free)
    add("free-space", "danger", {
      paths: low.map((volume) => volume.mount),
      consumer: free.mount,
      values: { free: free.free, total: free.total },
    });
  const capped = s.lanes.filter((l) => l.dangerous);
  const [firstCapped] = capped;
  if (firstCapped)
    add("memory-cap", "danger", {
      lanes: capped,
      consumer: firstCapped,
      values: { lanes: capped.length, floor: c.memoryFloor },
    });
  const [firstLoose] = loose;
  if (firstLoose) {
    const worst = firstLoose.some;
    add("stalls", worst > c.pressureRed ? "danger" : "warn", {
      waits: loose,
      lanes: loose.map((wait) => wait.lane),
      consumer: firstLoose.lane,
      values: { lanes: loose.length, worst },
    });
  }
  if (memoryFired) {
    const waits = owned("memory");
    add("system-memory", "warn", {
      waits,
      lanes: waits.map((wait) => wait.lane),
      consumer: swapConsumer,
      at: holderAt,
      values: { some: memory },
    });
  }
  if (cpuFired) {
    const waits = owned("cpu");
    add("system-cpu", "warn", {
      waits,
      lanes: waits.map((wait) => wait.lane),
      consumer: busiest(s.lanes) ?? "",
      values: { some: cpu },
    });
  }
  const busyUnits = where(j["service-cpu"], "fired").sort(
    (a, b) => (b.cpuHourPercent ?? 0) - (a.cpuHourPercent ?? 0),
  );
  const [busiestUnit] = busyUnits;
  if (busiestUnit)
    add("service-cpu", "warn", {
      groups: busyUnits,
      consumer: consumerOf(busiestUnit, s),
      values: {
        hour: busiestUnit.cpuHourPercent,
        threshold: c.serviceCpuPercent,
      },
    });
  const near = where(j["memory-high"], "fired");
  const [firstNear] = near;
  if (firstNear)
    add("memory-high", "warn", {
      groups: near,
      consumer: consumerOf(firstNear, s),
      verdictWorthy: false,
    });
  // A report the damage card already speaks for is not a second card: it names
  // the filesystem and the files, where this one can only name a file path.
  const spoken = new Set(
    damaged.flatMap((item) => (item.scrub ? [item.scrub.path] : [])),
  );
  const scrubs = s.storage.scrubs.filter(
    (scrub) => scrub.problem && !spoken.has(scrub.path),
  );
  const [firstScrub] = scrubs;
  if (firstScrub)
    add("scrub", "danger", {
      paths: scrubs.map((scrub) => scrub.path),
      consumer: firstScrub.path,
    });
  // A filesystem nothing has checked cannot report that it is undamaged, so
  // silence about it is the reading this card refuses to give.
  const unchecked = filesystems.filter(
    (item) => item.state === "never-checked" || item.state === "stale",
  );
  const [firstUnchecked] = unchecked;
  if (firstUnchecked)
    add("unchecked", "warn", {
      paths: unchecked.map((item) => item.mounts[0] ?? item.device),
      at: { kind: "path", path: firstUnchecked.id },
      consumer: firstUnchecked.mounts[0] ?? firstUnchecked.device,
      values: {
        filesystems: unchecked.length,
        never: unchecked.filter((item) => item.state === "never-checked")
          .length,
        oldest: Math.max(...unchecked.map((item) => item.checkAge ?? 0)),
        limit: c.scrubMaxAgeDays,
      },
    });
  // A filesystem whose state vsys could not read is not one it can pass over
  // in silence: Storage says the state is unknown, and so must the verdict.
  const opaque = filesystems.filter((item) => item.state === "unknown");
  const [firstOpaque] = opaque;
  if (firstOpaque)
    add("integrity-unknown", "warn", {
      paths: opaque.map((item) => item.mounts[0] ?? item.device),
      at: { kind: "path", path: firstOpaque.id },
      consumer: firstOpaque.mounts[0] ?? firstOpaque.device,
      values: { filesystems: opaque.length },
    });
  const large = where(j.scratch, "fired");
  const [firstLarge] = large;
  if (firstLarge)
    add("scratch", "warn", {
      paths: large.map((scratch) => scratch.path),
      consumer: firstLarge.path,
      verdictWorthy: false,
      values: {
        largest: Math.max(...large.map((scratch) => scratch.bytes ?? 0)),
        quota: c.scratchQuota,
      },
    });
  // A real agent can run temporary stand-ins without making them installs.
  const unconfirmed = s.procs.filter((proc) => {
    if (
      !proc.unconfirmedTool ||
      proc.age < c.pressureHoldSeconds ||
      standIn(proc, c)
    )
      return false;
    const lane = s.lanes.find((lane) => lane.pids.includes(proc.pid));
    return lane ? !standInLane(lane, s.procs, c) : true;
  });
  const [firstUnconfirmed] = unconfirmed;
  if (firstUnconfirmed)
    add("unconfirmed-tool", "warn", {
      procs: unconfirmed,
      consumer: firstUnconfirmed.unconfirmedTool ?? "",
      verdictWorthy: false,
      values: { processes: unconfirmed.length },
    });
  // Severity decides the order; the cause order table breaks a tie.
  const rank = { danger: 2, warn: 1, ok: 0 };
  return out.sort(
    (a, b) =>
      rank[b.level] - rank[a.level] || causeRank(a.id) - causeRank(b.id),
  );
}
/** Four meters. Each carries its numbers and the single biggest consumer. */
export function meters(s: Snapshot, c: Config): Meter[] {
  const top = busiest(s.lanes);
  const writer = topWriter(s.groups);
  const swap = sliceSum(s.groups, c.desktopSlice, (g) => g.swap);
  const swapped = swap !== null && swap > c.swapFloor;
  const holder = topSwapHolder(s.groups, c);
  const largest = [...s.groups]
    .filter((g) => g.name.endsWith(".scope"))
    .sort((a, b) => (b.memory ?? 0) - (a.memory ?? 0))[0];
  const load = buildLoad(s, c);
  const io = s.system.pressure.io?.some ?? null;
  const cpu = s.system.pressure.cpu?.some ?? null;
  const total = s.system.memory.MemTotal ?? null;
  const available = s.system.memory.MemAvailable ?? null;
  const free = leastFree(s.storage.volumes);
  // One rule for every meter: a quantity the level depends on that could not
  // be read is a warning, never an untroubled reading.
  const gauge = (n: number | null, red: number, amber: number): Level =>
    n === null ? "warn" : n > red ? "danger" : n > amber ? "warn" : "ok";
  return [
    {
      id: "cpu",
      level: gauge(cpu, c.pressureRed, c.pressureAmber),
      consumer: top ?? "",
      values: {
        // The stall percentage the level grades on, so the meter shows its cause.
        system: cpu,
        agents: agentTotal(s, c, "cpu"),
        desktop: sliceSum(s.groups, c.desktopSlice, (g) => g.cpuPercent),
        top: top?.cpu ?? null,
      },
    },
    {
      id: "memory",
      // A desktop slice the sample holds no root of is absent, not unread,
      // once every cgroup under the root was read; a failed read may have
      // hidden it, and then its swap is unread.
      level:
        sliceRoots(s.groups, c.desktopSlice).length ||
        !groupsComplete(s, c.cgroupRoot)
          ? gauge(swap, c.swapFloor, c.swapFloor)
          : "ok",
      consumer: consumerOf(largest, s),
      holder: swapped ? consumerOf(holder, s) : undefined,
      values: {
        used: total === null || available === null ? null : total - available,
        total,
        cache: agentTotal(s, c, "cache"),
        swap,
        largest: largest?.memory ?? null,
        holderSwap: swapped ? (holder?.swap ?? null) : null,
      },
    },
    {
      id: "disk",
      level: gauge(io, c.pressureRed, c.pressureAmber),
      consumer: consumerOf(writer, s),
      values: {
        some: io,
        full: s.system.pressure.io?.full ?? null,
        writeRate: writer?.writeRate ?? null,
        free: free?.free ?? null,
      },
    },
    {
      id: "builds",
      level: gauge(load.builds, s.system.cores * 2, s.system.cores),
      consumer: top ?? "",
      values: {
        builds: load.builds,
        linkers: load.linkers,
        cores: s.system.cores,
        lanes: load.lanes,
      },
    },
  ];
}
