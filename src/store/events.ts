import type { Config } from "../config/config";
import { escaped, standInLane } from "../model/lanes";
import { laneText } from "../model/naming";
import type { Lane, Proc, Snapshot } from "../model/types";
import {
  type Cause,
  type CauseId,
  causeEvidence,
  causeRank,
  causes,
  consumerName,
  consumerText,
  type Level,
  memoryHighJudgment,
  processesUnread,
  stallPressure,
  unjudged,
} from "../model/verdict";

export type EventKind =
  | "lane-start"
  | "lane-stop"
  | "cgroup-move"
  | "alert-open"
  | "alert-close"
  | "verdict";
/** Bound each warning record's participant payload and its rendered detail. */
export const MAX_EVENT_PROCESSES = 64;
/** One change between two samples. Every word and every unit belongs to the UI. */
export interface TimelineEvent {
  time: number;
  kind: EventKind;
  /** The lane, process or consumer the change is about. */
  subject: string;
  /** Its stable identity, since two lanes can carry one display name. */
  subjectId: string;
  /** The cause behind the change, empty when the ladder holds none. */
  cause: CauseId | "";
  /**
   * Identifiers the line needs: account, slice, tool, from, to, level, and
   * `source` "warden" on a memory-high alert the agent warden's warning raised.
   */
  names: Record<string, string>;
  /** The numbers behind the change, unformatted. */
  values: Record<string, number | null>;
  /** Observed warning participants, not command lines; null in older records. */
  processes?: Pick<Proc, "pid" | "start" | "comm">[] | null;
  /** Distinct pid/start identities beyond the list; null in older records. */
  processesOmitted?: number | null;
}
/** The slice a cgroup path sits in, which is what a lane event must name. */
export function sliceOf(path: string): string {
  const parts = path.split("/").filter(Boolean);
  const above = parts.slice(0, -1);
  return (
    above.findLast((part) => part.endsWith(".slice")) ?? above.at(-1) ?? ""
  );
}
/** A cause on one subject, waiting to open, open, or waiting to close. */
interface Watch {
  cause: CauseId;
  subject: string;
  subjectId: string;
  /** The systemd unit the subject name decoded from, empty when it is not one. */
  unit: string;
  /** `warden` where the warden's warning raised it, empty where vsys judged. */
  source: string;
  level: Level;
  verdictWorthy: boolean;
  values: Record<string, number | null>;
  participants?: {
    processes: Map<string, Pick<Proc, "pid" | "start" | "comm">>;
    // Exact distinct counts need these keys until the watch ends, including
    // omitted identities that disappear and return. Only the capped map ships.
    identities: Set<string>;
  };
  firstSeen: number;
  lastSeen: number;
  /**
   * The last sample that could not judge the cause. The close waits out the
   * hold from the later of this and `lastSeen`, so a reading that returns
   * below its threshold must stay there for the whole hold.
   */
  closeFrom: number;
  opened: boolean;
}
/** Severity leads the verdict, exactly as it leads the ladder. */
const severity: Record<Level, number> = { danger: 2, warn: 1, ok: 0 };
/**
 * The numbers this one subject contributed. A cause reports its worst or its
 * largest across every subject it groups, which is not what one alert about
 * one subject may claim.
 */
function subjectValues(
  cause: Cause,
  id: string,
  s: Snapshot,
  c: Config,
): Record<string, number | null> {
  if (cause.id === "desktop-swap")
    return { ...cause.values, floor: c.swapFloor };
  if (cause.id === "scratch")
    return {
      ...cause.values,
      bytes: s.storage.scratch.find((x) => x.path === id)?.bytes ?? null,
    };
  if (cause.id === "free-space") {
    const volume = s.storage.volumes.find((v) => v.mount === id);
    return {
      ...cause.values,
      free: volume?.free ?? null,
      total: volume?.total ?? null,
    };
  }
  if (cause.id === "service-cpu")
    return {
      ...cause.values,
      hour: s.services?.find((u) => u.path === id)?.cpuHourPercent ?? null,
    };
  if (cause.id === "stalls") {
    const lane = cause.lanes.find((l) => l.id === id);
    const wait = lane && stallPressure(lane, s, c);
    return { ...cause.values, worst: wait?.some ?? null };
  }
  return { ...cause.values };
}
/**
 * Who raised a memory-high alert on one group: `warden` where the warden's
 * warning stands in for vsys's threshold, so the row credits the warden.
 */
function source(cause: Cause, id: string, s: Snapshot): string {
  if (cause.id !== "memory-high") return "";
  const group = s.groups.find((g) => g.path === id);
  return group && memoryHighJudgment(group, s).judged === "warden"
    ? "warden"
    : "";
}
const sourced = (names: Record<string, string>, source: string) =>
  source ? { ...names, source } : names;
/**
 * A cause groups every subject it affects. Each of them is its own alert with
 * its own duration, so two escaped lanes are two alerts rather than one.
 */
/** One subject: what it is, what a reader calls it, and the unit behind it. */
interface Subject {
  id: string;
  name: string;
  unit?: string;
}
/**
 * One entry per identity, keeping every field any of them carried. A cause can
 * name one thing twice on purpose — `disk` lists the top writer as a lane and
 * as a group, because it is both — and the two entries know different halves:
 * the lane knows the reader's name, the group knows the systemd unit. Left as
 * two, the first creates the watch and the second cannot add to it, so the
 * unit is dropped for exactly the subject that has one.
 */
function merge(entries: Subject[]): Subject[] {
  const byId = new Map<string, Subject>();
  for (const entry of entries) {
    const seen = byId.get(entry.id);
    if (!seen) byId.set(entry.id, { ...entry });
    else if (entry.unit !== undefined && seen.unit === undefined)
      seen.unit = entry.unit;
  }
  return [...byId.values()];
}
export function subjects(cause: Cause, s: Snapshot): Subject[] {
  const named = merge([
    ...cause.lanes.map((lane) => ({ id: lane.id, name: laneText(lane) })),
    // A cgroup's own name is systemd's, not a reader's. `consumerName` is the
    // one place that turns one into a name, so an event says what a card says.
    ...cause.groups.map((group) => ({
      id: group.path,
      name: consumerName(group, s),
      unit: group.name,
    })),
    ...cause.paths.map((path) => ({ id: path, name: path })),
  ]);
  if (named.length) return named;
  // The cause is about nothing it can name — host pressure with no lane
  // stalled under it — so the subject is the host. The consumer is only what
  // the open reads as its name: it is a display name two lanes can share, and
  // a scope `at` points at can change identity mid-episode exactly as the
  // busiest lane can, so letting either decide this identity would fragment
  // one sustained episode into several, or merge namesakes, every time the
  // name changed. `at` is where to look, not a subject: it never joins
  // `named` and never decides this identity either.
  return [{ id: "", name: consumerText(cause.consumer) }];
}
/**
 * Events come from successive snapshots and from the one cause ladder. An
 * alert is a cause on that ladder, so desktop swap crossing its floor is the
 * desktop-swap cause opening and closing, never a second detection path.
 *
 * A level cause must hold for pressureHoldSeconds before it opens, and every
 * cause must stay away that long before it closes, so a value flapping across
 * a threshold records one alert rather than one per sample. An event cause
 * opens on the sample that shows it, since its evidence is gone by the next
 * one. The recorded duration is the time the cause was observed, which
 * excludes the wait before the close.
 *
 * A cause whose reading could not be taken is not away. An open alert stays
 * open while its subject goes unread, and a pending one ends, since an unread
 * sample holds nothing.
 */
export class EventLog {
  private previous: Snapshot | null = null;
  private watching = new Map<string, Watch>();
  private verdict: CauseId | "" = "";
  private verdictLevel: Level = "ok";
  /** The last accepted sample that read processes. */
  private processPrevious: Snapshot | null = null;
  private laneIdentities = new Map<
    string,
    { lane: Lane; recordStop: boolean }
  >();
  get previousTime(): number | undefined {
    return this.previous?.time;
  }
  /**
   * With no accepted predecessor, the first sample reports no change.
   *
   * Lane starts and stops and cgroup moves compare a sample with
   * `processPrevious`, the last one that read processes, never with a sample
   * that read none: a lane or a process missing from that is unread, not
   * gone. A sample that read no process records none of them, and an alert
   * on a lane it dropped stays open. A caller that stores history passes both
   * predecessors from storage, so this holds across a restart and beside
   * another dashboard's writes.
   */
  advance(
    s: Snapshot,
    c: Config,
    previous: Snapshot | null = this.previous,
    processPrevious: Snapshot | null = this.processPrevious,
  ): TimelineEvent[] {
    const out: TimelineEvent[] = [];
    const add = (
      kind: EventKind,
      subject: string,
      rest: Partial<TimelineEvent> = {},
    ): boolean => {
      if (!previous) return false;
      out.push({
        time: s.time,
        kind,
        subject,
        subjectId: subject,
        cause: "",
        names: {},
        values: {},
        ...rest,
      });
      return true;
    };
    const readNone = processesUnread(s);
    // What the processes last read showed, and nothing through a sample that
    // read none.
    const before = readNone ? null : processPrevious;
    // A stored predecessor can end a scope another writer observed. A scope
    // still present can be empty and retain the identity this writer saw.
    if (processPrevious !== this.processPrevious)
      for (const id of this.laneIdentities.keys())
        if (!processPrevious?.lanes.some((lane) => lane.id === id))
          this.laneIdentities.delete(id);
    // Baseline and stored predecessor lanes seed their stop decision once.
    // Later occupied samples update identity, not lifecycle admission.
    if (!readNone)
      for (const sample of [before, s]) {
        if (!sample) continue;
        for (const lane of sample.lanes) {
          const identity = this.laneIdentities.get(lane.id) ?? {
            lane,
            recordStop: !standInLane(lane, sample.procs, c),
          };
          if (lane.mainPid !== 0) identity.lane = lane;
          if (
            sample === s &&
            before &&
            !before.lanes.some((old) => old.id === lane.id)
          )
            identity.recordStop =
              identity.recordStop &&
              add("lane-start", laneText(lane), {
                subjectId: lane.id,
                // An unreadable account stays empty; the UI says it is unavailable.
                names: {
                  account: lane.account ?? "",
                  slice: sliceOf(lane.cgroup),
                  tool: lane.tool,
                },
                values: { pid: lane.mainPid },
              });
          this.laneIdentities.set(lane.id, identity);
        }
      }
    for (const lane of before?.lanes ?? []) {
      const identity = this.laneIdentities.get(lane.id);
      if (
        identity?.recordStop &&
        !s.lanes.some((live) => live.id === lane.id)
      ) {
        add("lane-stop", laneText(identity.lane), {
          subjectId: lane.id,
          names: {
            account: identity.lane.account ?? "",
            slice: sliceOf(identity.lane.cgroup),
          },
          values: { age: lane.age },
        });
      }
    }
    if (!readNone)
      for (const id of this.laneIdentities.keys())
        if (!s.lanes.some((lane) => lane.id === id))
          this.laneIdentities.delete(id);
    // The lanes the last read held that this unread sample dropped.
    const unreadLanes = new Set(
      readNone
        ? (processPrevious?.lanes ?? [])
            .filter((old) => !s.lanes.some((live) => live.id === old.id))
            .map((old) => old.id)
        : [],
    );
    // Process identity is the PID with its start time, so a reused PID is a
    // different process rather than a move.
    const identities = new Map(
      (before?.procs ?? []).map((p) => [`${p.pid}:${p.start}`, p]),
    );
    for (const p of s.procs) {
      const was = identities.get(`${p.pid}:${p.start}`);
      if (!was || was.group === p.group) continue;
      add("cgroup-move", `${p.comm} PID ${p.pid}`, {
        subjectId: `${p.pid}:${p.start}`,
        names: {
          from: was.group,
          to: p.group,
          fromSlice: sliceOf(was.group),
          toSlice: sliceOf(p.group),
          tool: p.tool ?? "",
        },
        // Confinement changed only when an agent left the agent slice. A
        // process that became an agent by exec was never confined, and the
        // lane's own cause reports it. Both ends are judged against this
        // sample's probe, so a slice appearing between the two samples is not
        // a move out of it.
        cause:
          was.tool !== null &&
          !escaped(was, c, s.capabilities) &&
          escaped(p, c, s.capabilities)
            ? "unconfined"
            : "",
        values: { pid: p.pid },
      });
    }
    const hold = c.pressureHoldSeconds * 1000;
    const ladder = causes(s, c);
    const live = new Set<string>();
    for (const cause of ladder) {
      for (const subject of subjects(cause, s)) {
        const key = `${cause.id}\u0000${subject.id}`;
        live.add(key);
        const watch: Watch = this.watching.get(key) ?? {
          cause: cause.id,
          subject: subject.name,
          subjectId: subject.id,
          unit: subject.unit ?? "",
          source: "",
          level: cause.level,
          verdictWorthy: cause.verdictWorthy,
          values: {},
          firstSeen: s.time,
          lastSeen: s.time,
          closeFrom: s.time,
          opened: false,
        };
        watch.lastSeen = s.time;
        watch.level = cause.level;
        // What a cgroup is called depends on the lane set, so a scope becoming
        // a lane renames the subject mid-hold. A watch that has not opened
        // takes the newest name and unit; one that has keeps what it reported,
        // so its verdict and its close name the alert the way its open did.
        if (!watch.opened) {
          watch.subject = subject.name;
          watch.unit = subject.unit ?? "";
          watch.source = source(cause, subject.id, s);
        }
        // The thresholds and the subject's own numbers belong to the event,
        // not to the settings the reader happens to hold when it is drawn.
        watch.values = subjectValues(cause, subject.id, s, c);
        if (cause.id === "unconfirmed-tool") {
          watch.participants ??= {
            processes: new Map(),
            identities: new Set(),
          };
          const participants = watch.participants;
          for (const { pid, start, comm } of cause.procs) {
            const identity = `${pid}:${start}`;
            participants.identities.add(identity);
            if (
              participants.processes.has(identity) ||
              participants.processes.size < MAX_EVENT_PROCESSES
            )
              participants.processes.set(identity, { pid, start, comm });
          }
        }
        this.watching.set(key, watch);
        // An alert that was never recorded as open cannot be recorded as closed.
        if (watch.opened) continue;
        // Evidence that is itself a change is gone by the next sample, so only
        // a level waits out the hold before it opens.
        if (
          causeEvidence[cause.id] === "level" &&
          s.time - watch.firstSeen < hold
        )
          continue;
        watch.opened = add("alert-open", subject.name, {
          subjectId: subject.id,
          cause: cause.id,
          // The unit name the subject decoded from, for the drill-down; a
          // reader who needs the raw name can still reach it.
          names: sourced(
            { level: cause.level, unit: watch.unit },
            watch.source,
          ),
          values: { ...watch.values },
          ...(watch.participants && {
            processes: [...watch.participants.processes.values()],
            processesOmitted:
              watch.participants.identities.size -
              watch.participants.processes.size,
            values: { ...watch.values, startTime: watch.firstSeen },
          }),
        });
      }
    }
    const unread = unjudged(s, c);
    for (const [key, watch] of this.watching) {
      if (live.has(key)) continue;
      // A cause must hold without a gap to open, so a pending watch ends the
      // moment it is absent or unread. Only an alert already recorded waits
      // out a gap.
      if (!watch.opened) {
        this.watching.delete(key);
        continue;
      }
      const subjects = unread[watch.cause];
      if (
        subjects === "all" ||
        subjects?.has(watch.subjectId) ||
        unreadLanes.has(watch.subjectId)
      ) {
        watch.closeFrom = s.time;
        continue;
      }
      if (s.time - Math.max(watch.lastSeen, watch.closeFrom) < hold) continue;
      this.watching.delete(key);
      add("alert-close", watch.subject, {
        subjectId: watch.subjectId,
        cause: watch.cause,
        names: sourced({ level: watch.level, unit: watch.unit }, watch.source),
        values: { durationMs: watch.lastSeen - watch.firstSeen },
        ...(watch.participants && {
          processes: [...watch.participants.processes.values()],
          processesOmitted:
            watch.participants.identities.size -
            watch.participants.processes.size,
          values: {
            durationMs: watch.lastSeen - watch.firstSeen,
            startTime: watch.firstSeen,
            endTime: watch.lastSeen,
          },
        }),
      });
    }
    // The verdict names the worst alert that opened, an alert waiting out its
    // close included, so a cause that steps away for a sample cannot flip it.
    // Severity decides first, then the cause order table. A live ladder
    // position cannot rank an alert the ladder is no longer reporting.
    const lead = [...this.watching.values()]
      .filter((watch) => watch.opened && watch.verdictWorthy)
      .sort(
        (a, b) =>
          severity[b.level] - severity[a.level] ||
          causeRank(a.cause) - causeRank(b.cause) ||
          a.firstSeen - b.firstSeen,
      )[0];
    const verdict = lead?.cause ?? "";
    const level = lead?.level ?? "ok";
    // A cause that escalates from a warning to danger is a new verdict.
    if (verdict !== this.verdict || level !== this.verdictLevel)
      add("verdict", lead?.subject ?? "", {
        subjectId: lead?.subjectId ?? "",
        cause: verdict,
        names: {
          previous: this.verdict,
          previousLevel: this.verdictLevel,
          level,
          // The verdict names a subject, so it carries what that subject
          // decoded from. Without it a selected Verdict row is the one change
          // whose raw scope handle a reader cannot reach.
          unit: lead?.unit ?? "",
        },
        values: lead ? { ...lead.values } : {},
      });
    this.verdict = verdict;
    this.verdictLevel = level;
    this.previous = s;
    this.processPrevious = readNone ? processPrevious : s;
    return out;
  }
}
