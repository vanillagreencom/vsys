import { type Config, choices, defaults } from "../config/config";
import { agentRows } from "../model/lanes";
import { shellLine } from "../model/shell";
import type {
  Capability,
  CapabilityId,
  LifetimeSource,
  Snapshot,
} from "../model/types";
import { bytes, count } from "./format";
import { homeRegions, storageRegions } from "./regions";

/**
 * What one setting is called in the list, what it means in full, and the unit
 * its stored number is written in. The label fits its column beside its value;
 * the sentence goes under the row the reader selected, so no line has to hold
 * both.
 */
export interface SettingInfo {
  label: string;
  help: string;
  /** The unit a stored number is written in, so its value can carry it. */
  unit?: "bytes" | "ms" | "seconds" | "hours" | "days" | "percent";
}
export const settingInfo: Record<string, SettingInfo> = {
  refreshMs: {
    label: "Refresh interval",
    help: "How often vsys reads system state.",
    unit: "ms",
  },
  historyHours: {
    label: "History window",
    help: "How far back the Timeline and the charts can reach.",
    unit: "hours",
  },
  persistence: {
    label: "Save history",
    help: "Keep recorded samples across restarts in the history database.",
  },
  sqlitePath: {
    label: "History database",
    help: "Where saved history is written.",
  },
  cgroupRoot: {
    label: "Resource groups path",
    help: "The cgroup tree for this login session, which every lane sits under.",
  },
  cgroupTop: {
    label: "Machine group root",
    help: "The machine-wide cgroup mount, read for whole-machine disk totals.",
  },
  procRoot: {
    label: "Process information",
    help: "The kernel's process directory.",
  },
  btrfsRoot: {
    label: "Btrfs information",
    help: "The kernel's Btrfs directory, read for filesystem error counters.",
  },
  sysBlockRoot: {
    label: "Block devices",
    help: "The kernel's block device directory, read for drive names.",
  },
  watchedSlices: {
    label: "Watched slices",
    help: "The slices whose scopes appear under Agents.",
  },
  agentSlice: {
    label: "Agent slice",
    help: "The slice agents belong in. On a machine that has it, a tool running outside it has escaped.",
  },
  desktopSlice: {
    label: "Desktop slice",
    help: "The slice the desktop session runs in, watched for swapping.",
  },
  agentTools: {
    label: "Agent programs",
    help: "Machine-local program names saved to the shared agent-tools overlay. Shipped names cannot be removed.",
  },
  excludeArgv: {
    label: "Not an agent",
    help: "Program names and whole flags that rule a process out, such as browser helpers. A flag ending in = matches any value.",
  },
  capMarkers: {
    label: "Build cap variables",
    help: "Environment names whose presence proves a build concurrency cap.",
  },
  linkerNames: {
    label: "Linkers",
    help: "Program names counted as link work.",
  },
  compilerNames: {
    label: "Compilers",
    help: "Program names counted as compile work.",
  },
  jobserverEnv: {
    label: "Token pool variables",
    help: "Environment names carrying the make token pool.",
  },
  memoryFloor: {
    label: "Low memory limit",
    help: "A lane whose effective memory cap is under this is called dangerous.",
    unit: "bytes",
  },
  swapFloor: {
    label: "Desktop swap warning",
    help: "Desktop swap above this raises the swapped-out cause.",
    unit: "bytes",
  },
  freeFloor: {
    label: "Low free space",
    help: "A filesystem with less free space than this raises a danger.",
    unit: "bytes",
  },
  pressureAmber: {
    label: "Wait warning",
    help: "The stall share at which a meter turns amber.",
    unit: "percent",
  },
  pressureRed: {
    label: "Wait danger",
    help: "The stall share at which a meter turns red.",
    unit: "percent",
  },
  pressureHoldSeconds: {
    label: "Wait before alert",
    help: "How long a stall must hold before it becomes an alert.",
    unit: "seconds",
  },
  serviceCpuPercent: {
    label: "Busy service (%/core)",
    help: "A system service whose average CPU over the last hour reaches this share of one core raises a card.",
    unit: "percent",
  },
  laneNaming: {
    label: "Lane name source",
    help: "Which fact names a lane's workspace: its worktree, its branch or a variable.",
  },
  laneEnv: {
    label: "Lane name variable",
    help: "The environment name read when the lane name source is a variable.",
  },
  laneNameParts: {
    label: "Lane name parts",
    help: "The parts that name a lane, in order. A listed pane composes nothing: a tmux pane address names no window a reader can place, so it selects a column of its own instead. Nothing is ever added to a name: where two lanes resolve to one, the process id beside them is what tells them apart.",
  },
  accountEnv: {
    label: "Account variables",
    help: "Environment names carrying the agent configuration directory.",
  },
  paneEnv: {
    label: "Pane variables",
    help: "Environment names carrying the terminal pane address.",
  },
  titleEnv: {
    label: "Window title variables",
    help: "Environment names carrying the terminal window title.",
  },
  sccacheNames: {
    label: "Compiler cache",
    help: "Program names counted as compiler cache clients.",
  },
  scratchDirs: {
    label: "Scratch directories",
    help: "Directories measured against the scratch quota. The temporary directories running agents name are measured whatever this list holds.",
  },
  scratchQuota: {
    label: "Scratch quota",
    help: "A scratch directory larger than this raises a housekeeping card.",
    unit: "bytes",
  },
  scratchRefreshMs: {
    label: "Scratch scan interval",
    help: "How often scratch directories are measured, separately from refresh.",
    unit: "ms",
  },
  scratchDutyPercent: {
    label: "Scratch scan share",
    help: "The share of one processor core a background scratch scan may hold.",
    unit: "percent",
  },
  btrfsMounts: {
    label: "Watched Btrfs mounts",
    help: "Mount points watched for error counters and free space. Empty watches every Btrfs mount.",
  },
  scrubDir: {
    label: "Scrub reports",
    help: "The directory a root scrub reporter leaves its reports in.",
  },
  smartDir: {
    label: "Drive reports",
    help: "The directory a privileged timer leaves smartctl reports in.",
  },
  errorMemoryPath: {
    label: "Error memory",
    help: "Where the time of each filesystem's last new error is kept, so it outlives the history window and a restart.",
  },
  scrubMaxAgeDays: {
    label: "Check age limit",
    help: "A filesystem checked longer ago than this stops reading as healthy.",
    unit: "days",
  },
  columns: {
    label: "Table columns",
    help: "The columns of the Agents table, in display order.",
  },
  sort: { label: "Sort column", help: "The column the Agents list sorts on." },
  descending: {
    label: "Largest first",
    help: "Sort the Agents list from the largest value down.",
  },
  sparkline: {
    label: "Chart style",
    help: "The characters a one-row chart is drawn with.",
  },
  units: {
    label: "Storage units",
    help: "Binary units count 1024 to the step; decimal units count 1000.",
  },
  notifications: {
    label: "Desktop notifications",
    help: "The rules whose alerts also reach the desktop through notify-send.",
  },
  writeMode: {
    label: "Agent actions",
    help: "Allow the agent detail's Freeze, Thaw and Stop to run, each after a confirmation. Off, they are copy text.",
  },
};
/**
 * The settings file's own row. It is not a stored setting: nothing here comes
 * from `Config`, so it sits outside `settingInfo` and `settingGroups` and is
 * drawn by its own row, the way the sources row is.
 */
export const settingsFileInfo: SettingInfo = {
  label: "Settings file",
  help: "Where an edit here is saved.",
};
/** Settings by what they change, so a reader finds one without a search. */
export const settingGroups: [string, string[]][] = [
  [
    "Display",
    ["units", "sparkline", "columns", "sort", "descending", "refreshMs"],
  ],
  ["History", ["historyHours", "persistence", "sqlitePath"]],
  [
    "Thresholds",
    [
      "pressureAmber",
      "pressureRed",
      "pressureHoldSeconds",
      "serviceCpuPercent",
      "memoryFloor",
      "swapFloor",
      "freeFloor",
      "scratchQuota",
      "scrubMaxAgeDays",
    ],
  ],
  [
    "Agents",
    [
      "agentTools",
      "excludeArgv",
      "watchedSlices",
      "agentSlice",
      "desktopSlice",
      "laneNaming",
      "laneEnv",
      "laneNameParts",
      "accountEnv",
      "paneEnv",
      "titleEnv",
    ],
  ],
  [
    "Builds",
    [
      "compilerNames",
      "linkerNames",
      "sccacheNames",
      "jobserverEnv",
      "capMarkers",
    ],
  ],
  [
    "Paths",
    [
      "cgroupRoot",
      "cgroupTop",
      "procRoot",
      "btrfsRoot",
      "sysBlockRoot",
      "btrfsMounts",
      "scrubDir",
      "smartDir",
      "errorMemoryPath",
      "scratchDirs",
      "scratchRefreshMs",
      "scratchDutyPercent",
    ],
  ],
  ["Program", ["notifications", "writeMode"]],
];
/** Names and missing-interface wording for the capabilities probed at start. */
export const capabilityLabels: Record<CapabilityId, string> = {
  cgroup2: "Resource groups (cgroup v2)",
  delegation: "Resource control for this login session",
  psi: "Pressure stall information",
  "io-stat": "Per-group disk counters",
  scrub: "Disk scrub reports",
  "kernel-log": "Kernel log (journal)",
  smart: "Drive lifetime reports",
  tmux: "Terminal panes (tmux)",
  hc: "Engine terminals (Herdr)",
  "agent-slice": "Agent slice",
};
/** The value each existing source supplies, before its raw probe detail. */
export const capabilityGives: Record<CapabilityId, string> = {
  cgroup2: "Resource groups and their limits",
  delegation: "Resource use in this login session",
  psi: "Time tasks spend waiting for resources",
  "io-stat": "Bytes read and written by each group",
  scrub: "Filesystem check results",
  "kernel-log": "Checksum read failures",
  smart: "Drive lifetime writes",
  tmux: "Pane addresses and titles",
  hc: "Terminal names, screens and jumps for verified agents",
  "agent-slice": "The shared group for agent processes",
};
/** What the interface never existing means, per capability. */
const absentReasons: Record<CapabilityId, string> = {
  cgroup2: "no cgroup v2 at the configured path",
  delegation: "resource control is not delegated to this login session",
  psi: "no PSI on this kernel",
  "io-stat": "no io.stat for these resource groups",
  scrub: "no readable scrub report directory",
  "kernel-log": "no journalctl on the path",
  smart: "no readable drive report directory",
  tmux: "no tmux on the path",
  hc: "no hc on the path",
  "agent-slice": "no agent slice is defined or running on this machine",
};
/**
 * What a source that refused means, where the generic sentence about a file
 * would mislead: the kernel log is a command, and its refusal is in its own
 * words beside this.
 */
const unreadableReasons: Partial<Record<CapabilityId, string>> = {
  hc: "Herdr terminal data could not be read",
  "kernel-log": "journalctl refused the search",
};
/**
 * What a present interface that answered with too little means, per
 * capability. A string covers the whole session; io-stat also covers the
 * narrower case where the root hands io down but one of the agent slice's own
 * ancestors does not hand it further, named by `cap.detail`, which `probeIoStat`
 * sets to that ancestor's name rather than to the missing controller list.
 */
const incompleteReasons: Partial<
  Record<CapabilityId, string | ((cap: Capability) => string)>
> = {
  "io-stat": (cap) =>
    cap.detail === "io"
      ? "the io controller is not delegated to the groups below this session"
      : `${cap.detail} does not hand the io controller down to the groups below it`,
  tmux: "tmux is installed but no server is answering",
  hc: "hc is installed but no Herdr core is running",
  "kernel-log":
    "journalctl answered with no kernel message this user can read, which usually takes membership of the systemd-journal group",
};
/**
 * What is missing from the screens while a capability is not available. A
 * reader cannot act on "no PSI on this kernel"; they can act on knowing that
 * every wait reading is blank rather than zero, and where those readings are.
 * Blank and zero are different answers, and a dashboard that shows zero for a
 * number it could not read is lying.
 */
const capabilityCost: Record<CapabilityId, string> = {
  cgroup2:
    "no resource group is read: Resources lists none, and Agents lists only agents running outside the agent slice",
  delegation:
    "group memory and memory limits, or CPU weights, are blank rather than zero on Resources and the agent detail",
  psi: "every wait reading is blank rather than zero, on Home, Agents, Resources and Timeline",
  "io-stat":
    "per-group disk writes are blank rather than zero, on Home and Storage",
  scrub: "Storage lists no scrub report, which is not the same as a clean one",
  "kernel-log":
    "Storage dates a new error only by the counter vsys watched, and names no inode a failed read was in",
  smart:
    "Storage shows no drive lifetime writes, which is not the same as none written",
  tmux: "a tmux pane id resolves to no address, and no agent's tmux pane can be read or switched to",
  hc: "Agents cannot show Herdr terminal names, read their screens or jump to them",
  "agent-slice":
    "agents are shown, but not compared against a shared limit, so none is called escaped",
};
/**
 * What a present interface vsys could not read costs, where that differs from
 * its absence. A slice vsys cannot read is still compared against; a masked
 * one is not, so it costs what an absent one does.
 */
const unreadCost: Partial<Record<CapabilityId, string>> = {
  "agent-slice":
    "agent totals are blank rather than zero, and an agent outside the slice still raises a card",
};
/**
 * What a reader loses while this capability is missing. io-stat's partial
 * loss (the root hands io down, but one of the agent slice's own ancestors
 * does not) always costs Home's per-scope reads under the withholding
 * ancestor. Whether it also costs Storage's slice-aggregate row turns on
 * `cap.belowSlice`, which `probeIoStat()` sets structurally rather than this
 * function inferring it from the failing component's name: a slice's own
 * `cgroup.subtree_control` gates only what it hands to its children, never
 * its own `io.stat`, so once the walk reaches the slice, `writeTotals()`'s
 * slice total still reads it and Storage is unaffected, whatever lower
 * ancestor withheld it next (the same holds for a plain directory between two
 * nested instances of the slice, which names neither the slice nor "io").
 * Only a withholding ancestor strictly above the slice cuts its own
 * `io.stat` off too, blanking Storage's row along with Home's. Comparing
 * `cap.detail` against `c.agentSlice` could not carry this once the slice's
 * name can recur at a depth that is not that occurrence's own.
 */
export function capabilityLoss(
  cap: Capability,
  c: Pick<Config, "agentSlice">,
): string {
  if (cap.available) return "";
  if (cap.id === "hc" && cap.failure === "unreadable")
    return "This sample has no verified Herdr terminals. Live screen reads and jumps require verification";
  if (
    cap.id === "io-stat" &&
    cap.failure === "incomplete" &&
    cap.detail !== "io"
  )
    return cap.belowSlice
      ? `disk writes are blank rather than zero, on Home, for the groups under ${cap.detail}; it does not hand the io controller to them`
      : `disk writes are blank rather than zero, on Home, for the groups under ${cap.detail}, and on Storage, for ${c.agentSlice}'s own total: ${cap.detail} does not hand the io controller down to it either`;
  const unread = cap.failure !== "absent" && cap.failure !== "masked";
  return (unread && unreadCost[cap.id]) || capabilityCost[cap.id];
}
/**
 * A line a reader can copy to supply a missing capability, and what it does.
 * vsys never runs it. It carries the MemoryHigh and MemoryMax values of the
 * warden's slice template in `warden/systemd/agents.slice`, and none of that
 * template's other limits. A masked slice is offered nothing: systemctl
 * refuses to set a property on a masked unit.
 */
export function capabilityOffer(
  cap: Capability,
  c: Pick<Config, "agentSlice">,
): { text: string; command: string } | null {
  if (cap.id !== "agent-slice" || cap.failure !== "absent") return null;
  return {
    text: `Optional: one line gives ${c.agentSlice} a memory limit. Agents started with systemd-run --user --slice=${c.agentSlice} --scope then share it, and any agent outside it is called escaped.`,
    command: shellLine([
      "systemctl",
      "--user",
      "set-property",
      c.agentSlice,
      "MemoryHigh=65%",
      "MemoryMax=90%",
    ]),
  };
}
/**
 * One cause per capability, derived from what the probe found rather than from
 * the identifier alone. A present file that cannot be read or does not parse
 * must not send the reader looking for a kernel that lacks the interface.
 */
export function capabilityReason(cap: Capability): string {
  switch (cap.failure) {
    case "absent":
      return absentReasons[cap.id];
    case "masked":
      return `${cap.source} is masked, so systemd never starts it`;
    case "unreadable":
      return (
        unreadableReasons[cap.id] ?? `${cap.source} exists but cannot be read`
      );
    case "malformed":
      return `${cap.source} is not in the expected format`;
    case "incomplete": {
      const reason = incompleteReasons[cap.id];
      if (typeof reason === "function") return reason(cap);
      return reason ?? `this login session is not given ${cap.detail}`;
    }
    default:
      return "";
  }
}

export function capabilityDisplay(cap: Capability, c: Config, s: Snapshot) {
  const reason = capabilityReason(cap);
  if (cap.id === "hc" && !cap.available && cap.failure === "unreadable") {
    if (agentRows(s).some((lane) => lane.engine?.status === "ready"))
      return {
        status: "partial read",
        reason: "some Herdr terminal data could not be read",
        loss: "Agents can still show names, read screens and jump for verified Herdr terminals",
      } as const;
    return {
      status: "read failed",
      reason,
      loss: capabilityLoss(cap, c),
    } as const;
  }
  return {
    status: cap.available
      ? "available"
      : cap.id === "hc" && cap.failure === "absent"
        ? "missing"
        : cap.id === "hc" && cap.failure === "incomplete"
          ? "stopped"
          : "not available",
    reason,
    loss: capabilityLoss(cap, c),
  } as const;
}
/**
 * The command that installs the scrub reporter vsys ships: the root helper
 * that writes one report per filesystem after each check, the drop-in that
 * runs it, and the line that creates its directory at boot. vsys runs no
 * privileged code, so the reader copies the line and runs it, or does not.
 */
export const reporterInstall =
  "curl -fsSL https://raw.githubusercontent.com/vanillagreencom/vsys/main/scripts/scrub-reporter/install | sudo bash";
/**
 * The command that installs the drive reporter vsys ships: the root helper
 * that writes one smartctl report per drive, its service and hourly timer,
 * and the line that creates its directory at boot.
 */
export const driveReporterInstall =
  "curl -fsSL https://raw.githubusercontent.com/vanillagreencom/vsys/main/scripts/smart-reporter/install | sudo bash";
/** The reporters vsys ships, by the capability each supplies. */
const reporters = {
  scrub: {
    dir: "scrubDir",
    command: reporterInstall,
    sentence:
      "No scrub reporter is installed, so no check reports to vsys: the check and the file names it finds need root, which vsys never has. A check also needs a btrfs-scrub timer for each filesystem.",
  },
  smart: {
    dir: "smartDir",
    command: driveReporterInstall,
    sentence:
      "No drive reporter is installed, so no smartctl report reaches vsys: smartctl needs root, which vsys never has. The reporter needs smartctl, from smartmontools.",
  },
} as const;
/**
 * The install line and why it is offered, where it would fill the gap: the
 * report directory does not exist, and it is the one the shipped reporter
 * writes to. A reader who pointed the directory elsewhere runs a reporter of
 * their own, and a directory that exists but cannot be read is not fixed by
 * installing anything. Where the vsys package installed the reporter,
 * nothing is left to install, and the line enables the timers it lacks: the
 * `btrfs-scrub` timers no filesystem has, or the drive reporter's own, or is
 * not offered at all.
 */
export function reporterOffer(
  s: Pick<Snapshot, "capabilities" | "storage">,
  c: Pick<Config, "scrubDir" | "smartDir">,
  id: CapabilityId,
): { sentence: string; command: string } | undefined {
  if (id !== "scrub" && id !== "smart") return undefined;
  const reporter = reporters[id];
  if (c[reporter.dir] !== defaults()[reporter.dir]) return undefined;
  const timers =
    id === "scrub"
      ? s.storage.missingScrubTimers
      : s.storage.missingSmartTimers;
  if (timers !== undefined)
    return timers?.length
      ? {
          sentence:
            id === "scrub"
              ? `The scrub reporter is installed with vsys and reports each check, but no timer checks ${count(timers.length, "filesystem")}: ${timers.join(", ")}.`
              : `The drive reporter is installed with vsys, but its timer ${timers.join(", ")} is not enabled, so no new smartctl report is written. The reporter needs smartctl, from smartmontools.`,
          command: shellLine([
            "sudo",
            "systemctl",
            "enable",
            "--now",
            ...timers,
          ]),
        }
      : undefined;
  const cap = s.capabilities.find((x) => x.id === id);
  return cap?.failure === "absent"
    ? { sentence: reporter.sentence, command: reporter.command }
    : undefined;
}
/** The source a drive's lifetime writes came from, as Storage names it. */
export const lifetimeSourceText: Record<LifetimeSource, string> = {
  smartctl: "smartctl",
  udisks: "udisks2",
};
/** One Settings line per capability, naming the reason and the source that decided it. */
export function capabilityLine(cap: Capability): string {
  if (cap.available) return `${capabilityLabels[cap.id]}: available`;
  const reason = capabilityReason(cap);
  return `${capabilityLabels[cap.id]}: not available${reason ? `: ${reason}` : ""} (${cap.source}: ${cap.detail})`;
}

/**
 * Which editor a setting opens. One judge, read by the key that opens the row
 * and by the box that draws under it, so what a reader is offered and what
 * their key does cannot disagree.
 */
export type EditorKind = "toggle" | "choice" | "list" | "text";
export function editorKind(key: string, value: unknown): EditorKind {
  if (typeof value === "boolean") return "toggle";
  if (choices[key]) return "choice";
  if (Array.isArray(value)) return "list";
  return "text";
}
/** `exportJson` reads as `Export json`: one word per camel hump, capitalised. */
export function actionLabel(action: string): string {
  const words = action.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
/**
 * A key that jumps to a region is named by its screen and the region's title:
 * `attention` alone does not say it is a key that moves the focus, or where to.
 */
const regionKeyLabels = new Map<string, string>([
  ...homeRegions.map((r): [string, string] => [r.action, `Home: ${r.title}`]),
  ...storageRegions.map((r): [string, string] => [
    r.action,
    `Storage: ${r.title}`,
  ]),
]);
export function settingLabel(key: string): string {
  if (settingInfo[key]) return settingInfo[key].label;
  if (!key.startsWith("keys.")) return key;
  const action = key.slice(5);
  return regionKeyLabels.get(action) ?? actionLabel(action);
}
/** The sentence under the selected row; a key binding needs none. */
export function settingHelp(key: string): string {
  return settingInfo[key]?.help ?? "";
}
/** Keep fractional seconds and every duration unit: age() floors seconds and minutes, so it cannot represent valid refresh intervals exactly. */
function interval(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const total = ms / 1000;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return [
    hours ? `${hours}h` : "",
    minutes ? `${minutes}m` : "",
    seconds || total < 60 ? `${seconds.toFixed(1).replace(/\.0$/, "")}s` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
/**
 * A stored value as the reader reads it: a byte count in its unit, an interval
 * as a duration, a boolean as a word, and a long list as what it starts with
 * and how much more it holds. The editor still opens the stored value, so
 * nothing here has to round-trip.
 */
export function settingDisplay(key: string, value: unknown, c: Config): string {
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (Array.isArray(value)) {
    // The collector watches every Btrfs mount when this list is empty.
    if (!value.length)
      return key === "btrfsMounts" ? "every Btrfs mount" : "none";
    const shown = value.slice(0, 3).join(", ");
    return value.length > 3 ? `${shown}, and ${value.length - 3} more` : shown;
  }
  if (typeof value === "number")
    switch (settingInfo[key]?.unit) {
      case "bytes":
        return bytes(value, c);
      case "ms":
        return interval(value);
      case "seconds":
        return `${value}s`;
      case "hours":
        return `${value}h`;
      case "days":
        return `${value}d`;
      case "percent":
        return `${value}%`;
    }
  return String(value);
}
