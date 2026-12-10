/** A source failure is visible in snapshots and the dashboard. */
export interface SourceError {
  source: string;
  message: string;
}
/** Pressure stall information, in percent and microseconds. */
export interface Pressure {
  some: number;
  full: number | null;
  total: number;
}
/** Cgroup v2 limits use null for unlimited or unread; read flags distinguish them. */
export interface Group {
  path: string;
  /** Device and inode of the directory; absent in older snapshots. */
  identity?: string | null;
  kernelPath?: string;
  parent: string;
  name: string;
  pids: number[];
  cpuUsec: number;
  cpuPercent: number | null;
  weight: number | null;
  cpuMax: string | null;
  memory: number | null;
  high: number | null;
  highRead: boolean;
  /** memory.max is null for the word max; maxRead separates that from an unread file. */
  max: number | null;
  maxRead: boolean;
  /**
   * The tightest memory.max above the configured root, on the root group, or
   * on every group when the root went unread. Absent in older snapshots.
   */
  above?: { max: number | null; read: boolean };
  swap: number | null;
  swapMax: number | null;
  swapMaxRead: boolean;
  tasks: number | null;
  tasksMax: number | null;
  tasksMaxRead: boolean;
  /** Page cache from memory.stat; io.stat totals since boot and their rates. */
  cache: number | null;
  /**
   * The `memory.stat` counters working memory takes from `memory`, null where
   * the file or any of the three went unread.
   */
  fileStat: FileStat | null;
  ioRead: number | null;
  ioWrite: number | null;
  readRate: number | null;
  writeRate: number | null;
  pressure: Record<string, Pressure | null>;
}
/** Bytes from a cgroup's `memory.stat`, under the kernel's names for them. */
export interface FileStat {
  inactiveFile: number;
  fileDirty: number;
  fileWriteback: number;
}
/** Only the selected environment fields leave the process collector. */
export interface Proc {
  pid: number;
  ppid: number;
  tty?: number;
  pgrp?: number;
  tpgid?: number;
  start: number;
  comm: string;
  command: string[];
  executable: string | null;
  cwd: string | null;
  group: string;
  state: string;
  threads: number;
  rss: number;
  swap: number | null;
  ticks: number;
  cpuPercent: number | null;
  age: number;
  env: Record<string, string>;
  envAvailable?: boolean;
  branch: string | null;
  tool: string | null;
  /**
   * A configured agent name this process carries that its tool's install
   * locations did not confirm, so it is not an agent. Absent in snapshots
   * recorded before vsys checked where a tool was installed.
   */
  unconfirmedTool?: string | null;
  /**
   * The one path `unconfirmedTool` was tested against: the executable for a
   * name match, the script for a scripted match. Null alongside a null
   * `unconfirmedTool`, and also where `unconfirmedTool` is set but vsys could
   * not read the script of a name with no configured install location, a
   * read failure that never drops the process or the name it carries.
   * Absent in snapshots recorded before vsys carried it, even where
   * `unconfirmedTool` is set.
   */
  unconfirmedPath?: string | null;
  /**
   * Which of the two checks `unconfirmedPath` went through: `"name"` when
   * the process matched the tool by its own executable name, where an
   * `executables` entry is the narrower fix; `"script"` when it matched by a
   * script a runtime ran, where a paths fragment stays right. Null alongside
   * a null `unconfirmedTool`. Absent in snapshots recorded before vsys
   * carried it, even where `unconfirmedTool` is set; advice there falls back
   * to the paths-fragment wording this field did not yet distinguish from.
   */
  unconfirmedMatch?: "name" | "script" | null;
  build: string | null;
}
/** Filesystem counters stay keyed by filesystem and device. */
export interface Volume {
  mount: string;
  device: string;
  fsid: string | null;
  options: string[];
  readOnly: boolean;
  free: number | null;
  total: number | null;
  errors: Record<string, number>;
  delta: Record<string, number>;
  sinceStart: Record<string, number>;
  countersAvailable?: boolean;
  /**
   * When the filesystem's corruption counter last grew, remembered across the
   * history window and across restarts. Null while vsys has never seen it
   * grow, which is not the same as no damage.
   */
  lastErrorAt?: number | null;
  /** How far the counter grew then. */
  lastErrorSize?: number | null;
  /**
   * When the reading before that growth was taken, so the growth happened
   * after this and by `lastErrorAt`. Null where that reading came from disk.
   */
  lastErrorBefore?: number | null;
  /**
   * When the reading from disk that growth was measured against was taken,
   * null where `lastErrorBefore` holds the bound or that reading carries no
   * time. The counter read no higher then, so the growth happened after it.
   */
  lastErrorStoredBefore?: number | null;
  /**
   * False where the record of past growth could not be read, so a null
   * `lastErrorAt` is a reading vsys does not have rather than one of none.
   */
  lastErrorKnown?: boolean;
}
export interface Scratch {
  path: string;
  bytes: number | null;
  /** Seconds since the entry's last modification; null where the scan could not measure it, whether or not its own stat succeeded. */
  age: number | null;
  modifiedAt?: number | null;
  error: string | null;
}
/**
 * Where a scratch root came from: a list other than the shipped one, the
 * shipped list (omitted from `config.toml` or pinned there unchanged), or the
 * temporary directory a running agent names in its environment.
 */
export type ScratchOrigin = "configured" | "default" | "agent";
/**
 * A measured scratch root and the reason vsys measured it. A row a build
 * stored before roots carried an origin reads null: that build measured only
 * the settings list, and whether the list was the default is not recorded.
 */
export interface ScratchRoot extends Scratch {
  origin: ScratchOrigin | null;
}
/**
 * One damaged block address from a scrub report, with every path it is
 * reachable under. The address is the unit of damage, not the file: on some
 * kernels it is only the start of the 64 KiB block the check could not
 * repair, so the reporter resolves every 4 KiB sector of that block, a path
 * under it is possibly damaged, more than one file can share the block, and
 * one extent can carry several names.
 * No path and no not-resolved mark has two sources: an older report's free
 * space or file already deleted, which the shipped reporter no longer writes
 * because it marks every no-extent answer, and a report whose listed files
 * have all been removed since it was written, which the collector drops
 * because only paths still on disk are listed.
 */
export interface DamagedAddress {
  logical: number;
  paths: string[];
  /**
   * False where the reporter could not name every file the address belongs
   * to, so the address lists none. Absent in a report that predates the
   * mark, which named what it resolved.
   */
  resolved?: boolean;
}
export interface Scrub {
  path: string;
  text: string;
  problem: boolean;
  /** False where the output could not be read, which is never a clean result. */
  readable?: boolean;
  /** The report's filesystem, retained while unreadable only for the same file version. Null leaves association unknown. */
  fsid?: string | null;
  startedAt?: number | null;
  status?: string | null;
  /** How long the scrub ran, in milliseconds. */
  duration?: number | null;
  uncorrectable?: number | null;
  corrected?: number | null;
  /** The checksum errors its `Error summary` counted. */
  csum?: number | null;
  /**
   * Damaged block addresses with the paths still on disk. Null where the
   * report carries no damaged-file section, which says nothing about files.
   */
  addresses?: DamagedAddress[] | null;
}
/** What a finished scrub is remembered by, once its own report is gone or replaced. */
export interface FinishedScrub {
  /** When it started. */
  at: number;
  /**
   * Whether it found damage: an address still listed, an uncorrectable
   * block, or a problem report whose count could not be read.
   */
  damaged: boolean;
  /** The counter growth it accounts for, null where its report dated or counted none. */
  covers?: ScrubCoverage | null;
}
/**
 * The counter growth a finished scrub accounts for. The kernel counts every
 * checksum mismatch a scrub finds, corrected or not, so growth seen before
 * the scrub ended, and no larger than the errors it counted, is the scrub's
 * own finding rather than an error after it.
 */
export interface ScrubCoverage {
  /** When the scrub started. */
  startedAt: number;
  /** When the scrub ended: its start plus its duration. */
  endedAt: number;
  /** The errors it counted, corrected and uncorrectable. */
  errors: number;
  /**
   * The checksum errors it counted, null where its report states none that
   * vsys could read. The corruption counter grows by one for each of these.
   */
  csum: number | null;
}
/**
 * One inode the kernel failed a checksum read in, as its log names it. The
 * kernel names the subvolume tree and the inode, not a path: resolving an
 * inode to a path needs root, which vsys does not have.
 */
export interface CsumFailure {
  /** The subvolume's tree id, the kernel's `root`. */
  root: number;
  inode: number;
  /** When the kernel last logged a failed read in this inode, in milliseconds. */
  at: number;
}
/**
 * Where a drive's lifetime writes came from: a smartctl report a root timer
 * left, or udisks2 over the system bus.
 */
export type LifetimeSource = "smartctl" | "udisks";
/** A block device with its lifetime writes, when a source reported them. */
export interface Device {
  name: string;
  /** Kernel device number "MAJ:MIN", the key io.stat writes are counted under. */
  number: string | null;
  model: string | null;
  lifetimeWritten: number | null;
  /** The source of `lifetimeWritten`, null wherever it is unknown. */
  source: LifetimeSource | null;
}
export interface Storage {
  mountsAvailable?: boolean;
  /** Bytes written since boot per device number, read at the cgroup v2 root. */
  deviceWrites?: Record<string, number> | null;
  devices?: Device[];
  volumes: Volume[];
  scratch: ScratchRoot[];
  sessions: Scratch[];
  /**
   * Default roots the last scan found absent. They are not configured on this
   * machine, so they carry no row and no source error.
   */
  scratchAbsent?: string[];
  scrubs: Scrub[];
  /**
   * Each filesystem's last FINISHED scrub, by lowercased filesystem id. The
   * reporter writes one report per filesystem and a later scrub overwrites
   * it, so a report that stopped early would otherwise erase the memory of
   * an earlier one that completed, outcome included: a finished check that
   * found damage must not be forgotten the moment the report naming it is
   * gone. This map is the collector's own memory, carried across samples, and
   * only a finished report ever moves it forward. Absent entries mean no
   * scrub has ever finished for that filesystem since the collector started.
   */
  lastFinishedScrub?: Record<string, FinishedScrub>;
  /**
   * Failed checksum reads the kernel logged, by filesystem id, newest first.
   * Null where the kernel log was not read, which is not a log of none; a
   * filesystem the log names no failure for has no entry.
   */
  csumFailures?: Record<string, CsumFailure[]> | null;
  /**
   * Whether udisks2 answered for lifetime writes: null where it did, the
   * failure where it did not, and absent where it was not asked, because a
   * drive report directory exists or the collector was given no udisks.
   */
  udisks?: { failure: CapabilityFailure; detail: string } | null;
  /**
   * Where the packaged scrub reporter is installed, the `btrfs-scrub@` timer
   * each filesystem with none enabled needs, and null where the enabled
   * timers could not be listed. Absent where no packaged reporter is.
   */
  missingScrubTimers?: string[] | null;
  /**
   * Where the packaged drive reporter is installed, its timer where systemd
   * calls it disabled, and null where its state could not be read. Absent
   * where no packaged reporter is.
   */
  missingSmartTimers?: string[] | null;
  scratchTime?: number | null;
  scratchPending?: boolean;
}
/** Counters observed over the window vsys actually watched. */
export interface SccacheDelta {
  hits: number;
  misses: number;
  windowMs: number;
}
/**
 * How the last stats query ended: counters read, no sccache on the PATH, or a
 * query that failed, timed out or answered without counters.
 */
export type SccacheState = "read" | "absent" | "failed";
/** sccache counters. An unreadable server stays distinguishable from zero work. */
export interface Sccache {
  state: SccacheState;
  hits: number | null;
  misses: number | null;
  sinceStart: SccacheDelta | null;
  recent: SccacheDelta | null;
}
export interface System {
  host: string;
  cores: number;
  load: number[];
  uptime: number;
  memory: Record<string, number>;
  pressure: Record<string, Pressure | null>;
  zram: {
    device: string;
    original: number;
    compressed: number;
    used: number;
  }[];
}
export interface LaneEngineTerminal {
  core: string;
  address: string;
}

/** An on-demand terminal reading, kept out of snapshots and exports. */
export type EngineDetail =
  | { kind: "proved"; name: string; title?: string; lines: string[] }
  | { kind: "identity"; reason: string };

export interface Lane {
  /** The cgroup key used for accounting, history and system actions. */
  id: string;
  /** Only managed terminals have an identity independent of the cgroup. */
  rowKey?: string;
  engine?: LaneEngineTerminal;
  name: string;
  /** An unreadable environment leaves the account unknown, never "default". */
  account: string | null;
  /** tmux pane address and window title, empty when the pane exported none. */
  pane: string;
  /**
   * The address a reader can type, `session:window.pane`. A `%N` handle is
   * resolved to one by the server; anything else the pane exported is already
   * an address and stands as it is, with no window name, which only the
   * server holds. Empty when a handle resolved to nothing: no tmux, no server
   * answering, the pane gone, or the handle belonging to another server. It
   * is never a reading of whether tmux is there, because a configured address
   * fills it with no tmux at all. The lane still acts through the raw `pane`
   * handle, which never changes.
   */
  address: string;
  window: string;
  /**
   * The pane belongs to a tmux server this vsys is not talking to, so its
   * handle names a different pane here. True when both servers are known and
   * differ, and when the lane's own server has stopped: whichever server now
   * answers on its socket hands out the same handles to other panes.
   */
  elsewhere: boolean;
  /**
   * Whether the tmux server the lane's `TMUX` names is still running, which
   * is what an attach to its socket needs: a stopped server's path may be
   * served by a newer one, where the same `%N` is a stranger's pane.
   * `running` when it is vsys's own server, or when its pid is a tmux server
   * that started no later than the lane's main process. `stopped` when vsys's
   * own server answers on that path under another pid, when any other process
   * holds the pid, or when a complete process read holds no such process.
   * `unknown` when the lane names no server, or when an incomplete read holds
   * no process with the pid.
   */
  server: "running" | "stopped" | "unknown";
  /**
   * Whether this lane's pane is the pane vsys is drawing in. Reading that one
   * would show vsys's own screen inside itself, one copy deeper on every
   * sample, and switching to it would move a reader who is already there.
   *
   * Three answers, because vsys cannot always find out and an answer it
   * cannot give read as `no` opens the capture this exists to close. Only `no`
   * permits a read, a switch or a copied command, and it is the one answer the
   * pane map must have spoken for: the lane's target resolves to the set of
   * panes it names, and a set leaving vsys's own pane out is `no` where the
   * map named that pane. A target the map cannot settle is decided by the
   * handle in the lane's own environment, or left undecided.
   */
  self: "yes" | "no" | "unknown";
  title: string;
  cwd: string;
  branch: string;
  tool: string;
  /** The cgroup this lane's work is charged to. */
  cgroup: string;
  mainPid: number;
  pids: number[];
  cpu: number | null;
  /** The lane's CPU as a share of the machine, in percent of all cores. */
  cpuShare: number | null;
  pressure: number | null;
  memoryPressure: number | null;
  ioPressure: number | null;
  /** Resident memory summed over the members; unknown with no member read. */
  rss: number | null;
  /** Page cache the kernel charges to this lane's cgroup. */
  cache: number | null;
  swap: number | null;
  readRate: number | null;
  writeRate: number | null;
  tasks: number | null;
  rustc: number | null;
  cargo: number | null;
  tests: number | null;
  /** Every build process in the lane counted by its kind. */
  builds: Record<string, number> | null;
  linkers: number | null;
  sccache: number | null;
  /**
   * Effective caps: the tightest limit any ancestor imposes. A null cap is
   * unlimited only while the cgroup tree covering the lane was read.
   */
  memoryMax: number | null;
  memoryMaxKnown: boolean;
  cpuWeight: number | null;
  jobs: number | null;
  jobserver: string | null;
  /** Null make jobs and jobserver mean unset only while this is true. */
  jobsKnown: boolean;
  /**
   * Seconds since the lane's oldest member started; unknown for a lane with no
   * member read on this sample.
   */
  age: number | null;
  state: string;
  /**
   * Tasks in uninterruptible wait, and the resource they wait on. Unknown,
   * with the state, for a lane with a member the sample did not read.
   */
  blocked: number | null;
  blockedOn: "io" | "memory" | null;
  unconfined: boolean;
  dangerous: boolean;
}

/** Fields derived from an agent's identity rather than the scope's readings. */
export type LaneIdentity = Pick<
  Lane,
  | "name"
  | "account"
  | "pane"
  | "address"
  | "window"
  | "elsewhere"
  | "server"
  | "self"
  | "title"
  | "cwd"
  | "branch"
  | "tool"
  | "jobs"
  | "jobserver"
  | "jobsKnown"
>;

export interface TerminalRow {
  /** The physical lane that supplies this row's scope readings. */
  id: string;
  rowKey: string;
  mainPid: number;
  engine: LaneEngineTerminal;
  identity: Partial<LaneIdentity>;
}

export type Rule =
  | "unconfined"
  | "memory-cap"
  | "btrfs-ro"
  | "btrfs-errors"
  | "scrub"
  | "memory-high"
  | "pressure"
  | "scratch";
export interface Alert {
  time: number;
  rule: Rule;
  subject: string;
  message: string;
  /**
   * `warden` on a memory-high alert the agent warden's warning raised, whose
   * desktop notice the warden delivers itself; absent where vsys judged.
   */
  source?: "warden";
}
/** A kernel or system interface the dashboard needs to fill a reading. */
export type CapabilityId =
  | "cgroup2"
  | "delegation"
  | "psi"
  | "io-stat"
  | "scrub"
  | "kernel-log"
  | "smart"
  | "tmux"
  | "hc"
  | "agent-slice";
/**
 * Why a source could not be used. The kinds are distinct diagnoses: a kernel
 * that never built the interface, a unit the user masked so systemd never
 * starts it, a file the user cannot read, a file that did not parse, and an
 * interface present but not giving what a reading needs.
 */
export type CapabilityFailure =
  | "absent"
  | "masked"
  | "unreadable"
  | "malformed"
  | "incomplete";
/**
 * Probed once when vsys starts; absence is a known limit, not a read failure.
 * Whether a tmux server answers, whether the agent slice exists and whether the
 * scrub and drive report directories exist are re-read each sample.
 */
export interface Capability {
  id: CapabilityId;
  available: boolean;
  /** Null while the capability is available. */
  failure: CapabilityFailure | null;
  /**
   * The file, directory or system interface that decided it: a path for most
   * capabilities, but a D-Bus service name for `smart` while udisks2 answers
   * in the report directory's place.
   */
  source: string;
  /** The system's own words when a read failed, or the values that decided it. */
  detail: string;
  /**
   * io-stat's "incomplete" failure alone: whether the failing ancestor sits at
   * or below the configured agent slice's own occurrence in the instance path
   * `probeIoStat` was walking, rather than strictly above it. A slice's own
   * `cgroup.subtree_control` gates only what it hands to its children, never
   * its own `io.stat`, so this is true from the depth the walk first reaches
   * the slice onward, whichever instance owns that depth: `writeTotals`'s
   * slice total survives exactly when this holds. Undefined for every other
   * failure, where the distinction does not apply.
   */
  belowSlice?: boolean;
}
/**
 * A `.service` unit under the system's own `system.slice`, outside the user
 * manager the groups come from, read once a minute for its hour of CPU.
 */
export interface Service {
  /** The cgroup path below `cgroupTop`, which is what an alert names. */
  path: string;
  /** The unit name as systemd writes it. */
  name: string;
  identity: string | null;
  /** Whether the last checkpoint read the unit's `cpu.stat`. */
  read: boolean;
  /**
   * Percent of one logical core over the last 60 minutes, null until the unit
   * has a checkpoint that old in this cgroup, and while it is unread.
   */
  cpuHourPercent: number | null;
  /** Percent of one core since the oldest retained checkpoint; display only. */
  cpuSoFarPercent: number | null;
  /** Span of that average, null with fewer than two checkpoints or an unread unit. */
  cpuSoFarMs: number | null;
}
/** A complete sample carries failures rather than converting them to zero. */
export type ProcessRead = "complete" | "incomplete" | "unknown";
export interface Snapshot {
  capabilities: Capability[];
  time: number;
  durationMs: number;
  system: System;
  groups: Group[];
  procs: Proc[];
  /** Collection-time outcome; unknown in records that predate it. */
  processRead: ProcessRead;
  storage: Storage;
  lanes: Lane[];
  /** Full row copies in snapshots retained before compact terminal rows. */
  agentRows?: Lane[];
  terminalRows?: TerminalRow[];
  alerts: Alert[];
  errors: SourceError[];
  /**
   * The units the last checkpoint read, null where `system.slice` could not
   * be listed or the record predates the read.
   */
  services: Service[] | null;
  /** Absent in snapshots recorded before the build-cache reading existed. */
  sccache?: Sccache;
  /**
   * Absent in snapshots recorded before vsys read the warden's leftovers, and
   * from a collector given no status path to read.
   */
  leftovers?: Leftovers;
  /**
   * The warden's own per-scope `near-limit` warnings on a fresh status.
   * Absent where vsys read no fresh status, and in snapshots recorded before
   * vsys read them.
   */
  wardenNearLimits?: WardenNearLimit[];
}
/** One `near-limit:SCOPE` item from the warden's `status.json`. */
export interface WardenNearLimit {
  /** The kernel cgroup path of the lane scope the item warns about. */
  kernelPath: string;
  /** The limits that lane's `near` lists: `memory`, `tasks`, or both. */
  near: string[];
}
/**
 * How the last read of the warden's status file ended: counts read, no file,
 * a file the warden stopped refreshing, or a file that could not be read or
 * parsed.
 */
export type LeftoversState = "read" | "absent" | "stale" | "failed";
/**
 * What test runs left behind, as the optional warden last counted it. Every
 * count is null unless the state is `read`, and also where the warden could
 * not take it: a failed pass, or no test-world pattern configured.
 */
export interface Leftovers {
  state: LeftoversState;
  /** When the warden wrote the status, in milliseconds; null with no file read. */
  time: number | null;
  testWorlds: number | null;
  failedUnits: number | null;
  testProcesses: number | null;
}
