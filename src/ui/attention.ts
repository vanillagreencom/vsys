import { agentToolsPath } from "../config/agent-tools";
import type { Config } from "../config/config";
import { safe } from "../model/export";
import { inSlice, sliceCompared } from "../model/lanes";
import { launcherCopy, launcherKnown, launcherTally } from "../model/launcher";
import { laneText, programName, workerName } from "../model/naming";
import { shellLine } from "../model/shell";
import type { CapabilityId, Lane, Proc, Snapshot } from "../model/types";
import {
  type Cause,
  causes,
  consumerName,
  consumerText,
  type Ladder,
  type Level,
  type Meter,
  memoryHighJudgment,
} from "../model/verdict";
import { capLines, fit, textWidth, wrapLines } from "./columns";
import { age, amount, bytes, count, gap, plural as p, share } from "./format";
import { possibleSentence } from "./integrity";
import { capabilityReason } from "./settings";

/**
 * The row the card's screen should land on. A card names one thing; opening it
 * and leaving the reader to find that thing again on the next screen wastes
 * the naming.
 */
export type Target =
  | { kind: "lane"; id: string; rowKey?: string }
  | { kind: "group"; path: string }
  | { kind: "path"; path: string }
  /** A system service, whose path sits under `cgroupTop`, not `cgroupRoot`. */
  | { kind: "service"; path: string }
  /**
   * A moment, and which change at it. Every change found in one sample shares
   * that sample's time, so the time alone names the first of them and not the
   * one the reader chose. The cursor is set from `at`; the row is found by
   * `id`.
   */
  | { kind: "time"; at: number; id: string };
export function laneLink({ id, rowKey }: Lane): Target {
  return { kind: "lane", id, ...(rowKey === undefined ? {} : { rowKey }) };
}
export interface Attention {
  /** One identifier per cause. Two lanes with one cause share one card. */
  id: string;
  /** The verdict line when this cause tops the ladder. */
  headline: string;
  title: string;
  /** The flyout already has the workers in this title. */
  namesWorkers?: boolean;
  /** Informational cards stay visible without adding a concern. */
  note?: boolean;
  /** Worker paragraphs in the first way, excluding machine readings. */
  waits?: { start: number; count: number };
  /**
   * The ways this card can write its description, best first, each of them the
   * paragraphs that way draws, one per idea. The screen picks one against the
   * rows it has: `cardDetail`.
   */
  ways: string[][];
  /**
   * The sentence the description ends with and gives up last: the lane names a
   * cut title needs under it. Empty on a card that names no lane.
   */
  keep: string;
  /** What the reader should do next, in words. */
  next: string;
  /** Read-only text to copy, built from configured names. */
  command?: string;
  view: "Agents" | "Storage" | "Resources" | "Builds" | "Settings";
  /** Absent when the card names no single row, such as a machine-wide stall. */
  target?: Target;
  danger: boolean;
  /** Housekeeping cards are never the verdict for the machine. */
  verdictWorthy: boolean;
}
/** The severity word, the sentence, and anything the headline says instead. */
type Copy = Omit<
  Attention,
  "id" | "danger" | "headline" | "verdictWorthy" | "ways" | "keep"
> & {
  word: string;
  headline?: string;
  /** `Attention.keep`, absent on a card that names no lane. */
  keep?: string;
  /**
   * `Attention.ways`, with a way of one paragraph written as that paragraph:
   * most causes have one sentence to say and say it plainly here.
   */
  ways: (string | string[])[];
};
/** The names a title lists before it stops counting and says how many remain. */
const listLimit = 4;
const list = (names: string[], limit = listLimit): string =>
  names.length > limit
    ? `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`
    : names.join(", ");
/** The rows the list of affected lanes may take. */
const laneLines = 2;
/** The width card copy is measured at when the caller is not a screen. */
const defaultDetailWidth = 80;
/** The sentences of a detail, joined in the order they are written. */
const join = (parts: string[]): string =>
  parts.filter((part) => part !== "").join(" ");
/** The blank row a description ends with, above the action lines. */
const blockGap = 1;
/**
 * The rows the paragraphs of a description draw at `width`: their own, and the
 * blank row between each pair of them. Both come out of the room the card has,
 * so a break a card takes is a row it cannot also spend on a fact.
 */
function blockRows(parts: string[], width: number): number {
  const text = parts.reduce(
    (rows, part) => rows + wrapLines(part, width).length,
    0,
  );
  return text + (parts.length - 1);
}
/**
 * The ways of writing one lead beside `keep`, most separated first: every idea
 * a paragraph of its own, then the lead's own ideas in one paragraph, then the
 * whole detail in one. A break costs the same row a fact does, so a card walks
 * this list before it moves to a shorter lead: it gives up a break before it
 * gives up a fact.
 */
function breakdowns(lead: string[], keep: string): string[][] {
  const parts = [...lead, keep].filter((part) => part !== "");
  const ways = [parts];
  if (lead.filter((part) => part !== "").length > 1 && keep !== "")
    ways.push([join(lead), keep]);
  if (parts.length > 1) ways.push([join(parts)]);
  return ways;
}
/**
 * The rows a description never goes below, however short the terminal is: one
 * row of the first thing the card has to say, and the sentence naming the
 * lanes at the rows that sentence is written to. Under this a card would say
 * nothing a reader could act on, so it draws taller than its room and the list
 * it sits in scrolls.
 */
function floorRows(keep: string): number {
  return 1 + (keep === "" ? 0 : 1 + laneLines);
}
/**
 * The description a card writes in the rows it has: the first way of writing
 * the first of the leads it offers that holds those rows beside the sentence
 * naming the lanes, which is written after it. A card lists its ways best
 * first, so the order it gives ground in reads where the copy is written, and
 * that order runs only where the room is genuinely short. When no way is short
 * enough the last is cut to what the lane sentence leaves, and that sentence
 * is cut last. `detailRows` in `src/ui/chrome.tsx` is where `rows` comes from.
 */
function fitDetail(
  leads: string[][],
  keep: string,
  width: number,
  rows: number,
): string[] {
  // The rows the paragraphs have: the room, less the blank above the action
  // lines, and never less than the floor.
  const room = Math.max(rows - blockGap, floorRows(keep));
  for (const lead of leads)
    for (const way of breakdowns(lead, keep))
      if (blockRows(way, width) <= room) return way;
  // Below every way it has: one paragraph, every break given up, cut to the
  // rows there are.
  const text = room;
  const last = join(leads[leads.length - 1] ?? []);
  if (keep === "") return [capLines(last, width, text)];
  // The cut falls on the lead rather than on the end of the joined sentence,
  // so `keep` survives it: it is the lane names the cut title needs under it.
  const kept = capLines(keep, width, text - 1);
  const rows2 = wrapLines(kept, width).length;
  return [join([capLines(last, width, text - rows2), kept])];
}
/**
 * The description an open card draws in the rows the screen leaves it, blank
 * rows included: the way of writing it that holds them, or the shortest way
 * cut to fit where nothing else will.
 */
export function cardDetail(
  card: Attention,
  width: number,
  rows: number,
): string[] {
  if (!card.waits?.count) return fitDetail(card.ways, card.keep, width, rows);
  const paragraphs = card.ways[0] ?? [];
  const room = Math.max(1, rows - blockGap);
  if (blockRows(paragraphs, width) <= room) return paragraphs;
  const compact = join(paragraphs);
  if (wrapLines(compact, width).length <= room) return [compact];

  // Keep the machine reading and the longest waits. A trailing swap holder
  // is a separate fact, so dropping it never adds a worker to the count.
  const { start, count } = card.waits;
  const lead = paragraphs.slice(0, start);
  const waits = paragraphs.slice(start, start + count);
  const ending = (shown: number) =>
    shown === count
      ? ""
      : `And ${count - shown} more. Agents lists every worker.`;
  let detail = ending(0);
  for (let shown = 0; shown <= count; shown++) {
    const candidate = join([...lead, ...waits.slice(0, shown), ending(shown)]);
    if (wrapLines(candidate, width).length > room) break;
    detail = candidate;
  }
  return [detail];
}
/**
 * Every affected lane, behind the head its card writes, for a detail that
 * opens under a title a narrow row cut. What it cannot fit it counts.
 */
function laneSentence(names: string[], width: number, head: string): string {
  // Each name takes at least one cell, plus the comma and space between
  // names. A wrap can consume the space at the end of a row.
  const limit = Math.floor(
    (laneLines * width - textWidth(head) + laneLines) / 3,
  );
  for (let keep = Math.min(limit, names.length); keep >= 1; keep--) {
    const more =
      keep === names.length ? "" : ` and ${names.length - keep} more`;
    const sentence = `${head}${names.slice(0, keep).join(", ")}${more}.`;
    if (wrapLines(sentence, width).length <= laneLines) return sentence;
  }
  if (names.length <= 1)
    return capLines(`${head}${names.join("")}.`, width, laneLines);
  // Not even one name fits beside the count of the rest. The name gives way
  // and the count stays: the names are on the screen Enter opens, the count
  // of how many there are is only here.
  const rest = ` and ${names.length - 1} more.`;
  const named = (room: number) => `${fit(`${head}${names[0]}`, room)}${rest}`;
  let room = laneLines * width - textWidth(rest);
  while (room > 1 && wrapLines(named(room), width).length > laneLines) room--;
  return named(room);
}

const wholePercent = (n: number | null | undefined) =>
  n == null ? gap : `${Math.round(n)}%`;
const resources = { cpu: "the CPU", memory: "memory", io: "the disk" };
const period = "over the last 10 seconds";

type Worker = ReturnType<typeof workerName>;
type IdentifyWorker = (worker: Lane | Proc) => Worker;

function workerText({ name, place, mainPid }: Worker, width?: number): string {
  const label = place ? safe(name) : "Worker";
  const room =
    width === undefined
      ? 0
      : width - textWidth(laneText({ name: "", mainPid }));
  return laneText({
    name: place === "in" && room > 1 ? fit(label, room).trimEnd() : label,
    mainPid,
  });
}

function workerTitle(
  { name: raw, place }: Worker,
  count: number,
  effect: string,
) {
  const name = safe(raw);
  const more = count > 1 ? ` and ${count - 1} more` : "";
  const noun = p(count, "worker", "workers");
  const prefix = place ? `The ${noun} ${place}` : `The ${noun}`;
  const suffix = `${more} ${effect}`;
  const title = `${prefix}${name ? ` ${name}` : ""}${suffix}`;
  if (textWidth(title) <= 80) return title;
  // Reserve the reason and count before shortening the folder.
  const short = p(count, "Worker", "Workers");
  const room = 80 - textWidth(`${short} ${suffix}`);
  const label = place === "on" ? name : fit(name, room).trimEnd();
  return `${short}${label ? ` ${label}` : ""}${suffix}`;
}

function waitDetails(
  cause: Cause,
  identify: IdentifyWorker,
  width: number,
  lead: string[] = [],
  tail: string[] = [],
) {
  const waits = cause.waits.map(({ lane, resource, some }) => {
    const reading = ` waited for ${resources[resource]} ${wholePercent(some)} of the time ${period}.`;
    return `${workerText(identify(lane), width - textWidth(reading))}${reading}`;
  });
  return {
    ways: [[...lead, ...waits, ...tail]],
    waits: { start: lead.length, count: waits.length },
  };
}

/** Every word and every formatted number the Overview shows lives here. */
function copy(
  cause: Cause,
  s: Snapshot,
  c: Config,
  identify: IdentifyWorker,
  basePath: string[],
  width: number,
): Copy {
  const b = (n: number | null | undefined) => bytes(n, c);
  const v = cause.values;
  const n = cause.lanes.length;
  const consumer = consumerText(cause.consumer);
  const mounts = list(cause.paths);
  const [firstLane] = cause.lanes;
  const lane: Target | undefined =
    n === 1 && firstLane ? laneLink(firstLane) : undefined;
  // Where a card whose row is a group lands. A cause states `at` when the row
  // to open is not one of the things it affects; otherwise the first affected
  // group is that row.
  const group: Target | undefined =
    cause.at ??
    (cause.groups[0]
      ? { kind: "group", path: cause.groups[0].path }
      : undefined);
  const first: Target | undefined = cause.paths[0]
    ? { kind: "path", path: cause.paths[0] }
    : undefined;
  const paths = cause.paths.length;
  switch (cause.id) {
    case "unconfined": {
      const escaped = cause.escapes.flatMap(({ procs }) => procs);
      const workers = cause.escapes.flatMap(({ lane, procs }) =>
        procs.length ? procs.map(identify) : [identify(lane)],
      );
      const [firstWorker] = workers;
      const tools = new Set(cause.escapes[0]?.procs.map((proc) => proc.tool));
      const tool =
        tools.size === 1 ? cause.escapes[0]?.procs[0]?.tool : undefined;
      // A card names a launcher only where one exists to have placed the
      // agent; anywhere else it states the limit that does not apply.
      const launcher = launcherKnown(s.capabilities, c);
      const groups = launcher
        ? launcherCopy(escaped, s.procs, c, basePath)
        : [];
      const said = groups.map((g) => g.conclusion);
      const workerHead =
        workers.length > n
          ? `${workers.length} workers in ${n} ${p(n, "scope", "scopes")}: `
          : `${p(n, "Worker", "Workers")}: `;
      // What a narrow panel gives up, in order: the ancestor chains, then a
      // conclusion at a time from the last. The first conclusion and the lane
      // sentence are what the card exists to say. Every conclusion given up is
      // counted, including one whose cgroup another conclusion still names.
      const rungs = [groups.map((g) => `${g.conclusion}${g.started}`), said];
      for (let kept = said.length - 1; kept >= 1; kept--) {
        const gone = said.length - kept;
        rungs.push([
          ...said.slice(0, kept),
          `And ${gone} more ${p(gone, "group", "groups")} of processes not written here.`,
        ]);
      }
      // At the floor a panel can be, one whole conclusion and the count of
      // what went do not fit in the rows left beside the lane sentence. The
      // last rung states every conclusion as a count instead, so what the
      // card shows there is whole rather than a sentence the cut ended.
      rungs.push([launcherTally(groups)]);
      return {
        word: "Danger",
        title: firstWorker
          ? workerTitle(
              firstWorker,
              workers.length,
              p(
                workers.length,
                "runs without its usual limits and can slow this computer",
                "run without their usual limits",
              ),
            )
          : "",
        namesWorkers: true,
        ways: groups.length
          ? rungs
          : ["The agent limits do not apply to these processes."],
        keep: laneSentence(
          workers.map((worker) => workerText(worker)),
          width,
          workerHead,
        ),
        next: launcher
          ? `Stop each process, then restart it through the agent launcher.`
          : "Stop each process and restart it with the agent limits.",
        command: tool
          ? shellLine([
              "systemd-run",
              "--user",
              `--slice=${c.agentSlice}`,
              "--scope",
              "--",
              tool,
            ])
          : undefined,
        view: "Agents",
        target: lane,
      };
    }
    case "read-only":
      return {
        word: "Danger",
        title: `${paths} ${p(paths, "mount is", "mounts are")} read-only: ${mounts}`,
        ways: ["Programs cannot save changes on these mounts."],
        next: "Open Storage, then check the kernel log for the error that forced the mount read-only.",
        view: "Storage",
        target: first,
      };
    case "damaged-files": {
      // A remembered check has no address counts. Sum known filesystem counts
      // without letting an unread filesystem erase them.
      const known = cause.damage.filter((d) => d.files !== null);
      const unread = cause.damage.length - known.length;
      const allUnread = known.length === 0;
      const files = known.reduce((sum, d) => sum + (d.files ?? 0), 0);
      const unnamed = known.reduce((sum, d) => sum + (d.unnamed ?? 0), 0);
      // A filesystem's own block count is null independently of its files
      // count: a finished, readable report can still carry no uncorrectable
      // figure. Summing only the filesystems that do have one, with no word
      // about the rest, would fold their unread share in as if it were zero;
      // naming how many are missing keeps the stated total honest instead.
      const blocksKnown = cause.damage.filter((d) => d.blocks !== null);
      const blocksUnread = cause.damage.length - blocksKnown.length;
      const blocks = blocksKnown.length
        ? blocksKnown.reduce((sum, d) => sum + (d.blocks ?? 0), 0)
        : null;
      // `allUnread`'s own sentence already says the report is gone, which
      // covers blocks too; everywhere else, no filesystem's own block count
      // being known is itself a reading this card must not pass over, same
      // as a partial one.
      const repaired =
        blocks !== null
          ? `The last check could not repair ${count(blocks, "block")}${blocksUnread ? `, not counting ${count(blocksUnread, "filesystem")} whose block count is unread` : ""}. `
          : allUnread
            ? ""
            : "No filesystem here has a readable block count. ";
      // Names how many of the aggregated filesystems have no report of their
      // own, so a mixed card never reads a readable filesystem's own total as
      // if it already covered one that stayed unread.
      const unreadNote = unread
        ? ` ${count(unread, "filesystem")} here ${p(unread, "has", "have")} no report naming its damage, so the damage there is not in this count.`
        : "";
      // `cause.paths` and `cause.damage` are built from the same
      // `damaged.map(...)` call and so share one index in `paths` order (see
      // `Cause.damage`'s own doc comment). A mixed card's two instructions
      // each address a different subset of that one list, so the reader needs
      // each subset's own mounts named, not just its count.
      const isUnread = (i: number): boolean => cause.damage[i]?.files === null;
      const unreadMounts = cause.paths.filter((_, i) => isUnread(i));
      const knownMounts = cause.paths.filter((_, i) => !isUnread(i));
      // The plural clause's own group phrase, substituted with the specific
      // mounts it covers when a mixed card names a subset instead of the
      // whole card's filesystems.
      const groupPhrase = "each of these filesystems";
      const namedClause = (text: string, names: string[]): string =>
        text.replace(groupPhrase, () => list(names));
      // [singular, plural] pairs; `p()` below picks between them once rather
      // than at each branch. `checkUnread` is read with `unread`'s own count,
      // scoped to the filesystems that stayed unread; `knownRemedy` with
      // `known.length`'s, scoped to the ones a report speaks for.
      const checkUnread: [string, string] = [
        "Open Storage and run a check on that filesystem to find out which files hold the damage.",
        `Open Storage and run a check on ${groupPhrase} to find out which files hold the damage.`,
      ];
      const knownRemedy: [string, string] =
        !files && !unnamed
          ? [
              "Open Storage and check the filesystem again; an address with no file clears on the next check.",
              `Open Storage and check ${groupPhrase} again; an address with no file clears on the next check.`,
            ]
          : !files
            ? [
                "Open Storage and read the check report; restore what the unnamed blocks held from a backup or a snapshot.",
                `Open Storage and read the check report for ${groupPhrase}; restore what the unnamed blocks held from a backup or a snapshot.`,
              ]
            : [
                "Open Storage and open the filesystem, then restore the damaged data from a backup or a snapshot; more than one file can share a block, and an older reporter may have listed only the block's start, so the one that failed may not be among the names shown.",
                `Open Storage and open ${groupPhrase}, then restore the damaged data from a backup or a snapshot; more than one file can share a block, and an older reporter may have listed only the block's start, so the one that failed may not be among the names shown.`,
              ];
      // A mixed card never tells the reader to restore from a report as if
      // every damaged filesystem had one: the unread filesystems take their
      // own check-first instruction before the readable ones' remedy. Neither
      // clause leaves the reader to guess which mount it addresses: a mixed
      // card names each subset's own mounts instead of the generic phrase the
      // single-state branches below keep.
      const next = allUnread
        ? p(paths, ...checkUnread)
        : unread
          ? `${namedClause(checkUnread[1], unreadMounts)} ${namedClause(knownRemedy[1], knownMounts)}`
          : p(paths, ...knownRemedy);
      return {
        word: "Danger",
        title: files
          ? `Damage on ${mounts}: ${count(files, "possibly damaged file")}`
          : `Damaged data on ${mounts}`,
        ways: [
          allUnread
            ? `${repaired}The report naming this damage is no longer available, so vsys cannot say which files hold it.`
            : files
              ? `${repaired}${possibleSentence}${unnamed ? ` ${count(unnamed, "damaged block")} could not be tied to a file, so the files listed are not all of the damage.` : ""}${unreadNote}`
              : unnamed
                ? `${repaired}The report could not name a file for ${count(unnamed, "damaged block")}, so the damage may sit in files it does not list.${unreadNote}`
                : `${repaired}The report named no file, so the damage is in free space or in a file already deleted.${unreadNote}`,
        ],
        // The step never says to remove a listed file: the report cannot say
        // which file under a block is damaged, so a step that names one may
        // name a sound file.
        next,
        view: "Storage",
        target: cause.at ?? first,
      };
    }
    case "new-errors": {
      // One sentence for either source or both: the clauses are written in
      // lower case and the sentence starts with a capital.
      const recorded = [
        ...(v.since == null
          ? []
          : [
              `the counter grew ${age(v.since)} ago${v.size == null ? "" : ` by ${count(v.size, "failed read")}`}`,
            ]),
        ...(v.logged == null
          ? []
          : [`the kernel logged a failed checksum read ${age(v.logged)} ago`]),
      ].join(", and ");
      return {
        word: "Danger",
        title: `New errors on ${mounts} since the last check`,
        // The numbers belong to one filesystem. Naming several gives the
        // sentence without them rather than one filesystem's as the whole.
        ways: [
          paths === 1
            ? `${recorded.charAt(0).toUpperCase()}${recorded.slice(1)}. ${v.checked == null ? "No full check has ever run." : `The last full check ran ${age(v.checked)} ago.`} Nothing has read the filesystem end to end since, so no check has said what the damage cost.`
            : "Each of these filesystems recorded an error after the last check that read it end to end, so no check has said what the damage cost. Open each one for its own times.",
        ],
        next:
          paths === 1
            ? "Open Storage and run a check on that filesystem, then read the damaged files it names."
            : "Open Storage and run a check on each of these filesystems, then read the damaged files it names.",
        view: "Storage",
        target: cause.at ?? first,
        headline: `Danger: new errors on ${mounts}, unchecked since`,
      };
    }
    case "integrity-unknown":
      return {
        word: "Unknown",
        title: `${paths} ${p(paths, "filesystem cannot", "filesystems cannot")} report whether ${p(paths, "its", "their")} data is sound: ${mounts}`,
        ways: [
          "A check report, or a counter the state depends on, could not be read. The filesystem is not reported healthy on a reading vsys does not have.",
        ],
        next: "Open Storage and read the report under that filesystem, then check the report directory and the error memory file.",
        view: "Storage",
        target: cause.at ?? first,
      };
    case "unchecked": {
      const never = v.never ?? 0;
      // A limit the cause did not state is left out rather than shown as zero.
      const limit =
        v.limit === null || v.limit === undefined
          ? ""
          : ` The limit is ${count(v.limit, "day")}.`;
      return {
        word: "Unknown",
        // One card can name filesystems in both states. Where it does, the
        // title counts them apart rather than calling every one of them never
        // checked, which would misstate the ones a timer did check.
        title:
          never === paths
            ? `${count(never, "filesystem")} never checked for damage: ${mounts}`
            : never === 0
              ? `${paths} ${p(paths, "filesystem has", "filesystems have")} not been checked in ${age(v.oldest ?? 0)}: ${mounts}`
              : `${count(paths, "filesystem")} unchecked for damage, ${never} of them never: ${mounts}`,
        ways: [
          `The error counter counts failed reads, not damaged files, so it stays flat while nothing reads the damage. Only a full check reads every block.${limit}`,
        ],
        next: "Run a check on each filesystem, or install the timer that writes a report into the report directory.",
        view: "Storage",
        target: cause.at ?? first,
      };
    }
    case "device-errors":
      return {
        word: "Danger",
        title: `New device errors on ${mounts}`,
        ways: [
          `Error counters on ${consumer} increased since the previous sample.`,
        ],
        next: "Open Storage and read the per-device counters before writing more data to these devices.",
        view: "Storage",
        target: first,
      };
    case "disk": {
      // The first lane is the writer's own only when the writer resolved to one.
      const writer =
        cause.lanes[0]?.id === cause.groups[0]?.path
          ? cause.lanes[0]
          : undefined;
      return {
        word: cause.level === "danger" ? "Slow" : "Busy",
        title: "The disk is overloaded, so all work runs slower",
        ...waitDetails(cause, identify, width, [
          `Tasks waited for the disk ${wholePercent(v.some)} of the time ${period}. ${consumer} wrote ${b(v.writeRate)}/s.`,
        ]),
        next: writer
          ? `Reduce the number of build jobs for ${workerText(identify(writer))}.`
          : "Open Resources and check what is writing to disk.",
        // No resolved group is no path, and a command naming an unresolved
        // path is one a reader would copy and run against nothing.
        command: cause.groups[0]
          ? shellLine([
              "cat",
              `${c.cgroupRoot}/${cause.groups[0].path}/io.stat`,
            ])
          : undefined,
        view: writer ? "Agents" : "Resources",
        target: writer ? laneLink(writer) : group,
      };
    }
    case "desktop-swap": {
      const compared = sliceCompared(s.capabilities);
      return {
        word: "Slow",
        headline: `Slow: desktop swapped out, agents hold ${b(v.cache)} of page cache`,
        title: `The desktop may respond slowly: ${b(v.swap).replace(".0 ", " ")} of it moved from memory to disk`,
        ways: [
          `${consumer ? `${consumer} holds ${b(v.holder)} in swap. ` : ""}${v.cache == null ? "" : `Agents hold ${b(v.cache)} in the file cache.`}`.trim() ||
            "The desktop has data in swap.",
        ],
        next: "Run fewer builds at once.",
        command: compared
          ? shellLine(["cat", `${c.cgroupRoot}/${c.agentSlice}/memory.stat`])
          : undefined,
        view: "Resources",
        target: group,
      };
    }
    case "free-space": {
      const minimum = `${consumer} has ${b(v.free)} free of ${b(v.total)}`;
      return {
        word: "Danger",
        title:
          paths > 1
            ? `${paths} filesystems have low free space: ${mounts}`
            : minimum,
        ways: [
          paths > 1
            ? `${minimum}. Free space on ${cause.paths.join(", ")} is below the configured floor of ${b(c.freeFloor)}.`
            : `Free space is below the configured floor of ${b(c.freeFloor)}.`,
        ],
        next: `Open Storage and remove build output or scratch data from ${p(paths, "that filesystem", "each of these filesystems")}.`,
        view: "Storage",
        target: consumer ? { kind: "path", path: consumer } : undefined,
      };
    }
    case "memory-cap": {
      const workers = cause.lanes.map((lane) => ({
        lane,
        worker: identify(lane),
      }));
      const firstWorker = workers[0]?.worker;
      const cap = firstLane?.memoryMax;
      const limit =
        cap == null
          ? ""
          : `: it may use only ${b(cap).replace(".0 ", " ")} of memory`;
      return {
        word: "Danger",
        title: firstWorker
          ? workerTitle(firstWorker, n, `may stop early${n === 1 ? limit : ""}`)
          : "",
        namesWorkers: true,
        ways: ["The limit can stop work before it finishes."],
        keep: laneSentence(
          workers.map(({ lane, worker }) =>
            worker.name || worker.mainPid
              ? workerText(worker)
              : safe(laneText(lane)),
          ),
          width,
          `${p(n, "Worker", "Workers")}: `,
        ),
        next: "Open Agents and check the memory limit for each worker.",
        command: shellLine([
          "systemctl",
          "--user",
          "show",
          c.agentSlice,
          "-p",
          "MemoryMax",
        ]),
        view: "Agents",
        target: lane,
      };
    }
    case "stalls": {
      const [worst] = cause.waits;
      if (!worst)
        throw new Error("Missing pressure reading for a waiting worker");
      const resource = resources[worst.resource];
      const mixed = cause.waits.some(
        (wait) => wait.resource !== worst.resource,
      );
      const effect =
        n > 1
          ? mixed
            ? `run slower: the longest wait is for ${resource}`
            : `run slower: they wait for ${resource}`
          : s.groups.find((g) => g.path === worst.lane.cgroup)?.pressure[
                worst.resource
              ]?.full === 100
            ? `is stopped: it waits for ${resource}`
            : `runs slower: it waits for ${resource} ${wholePercent(worst.some)} of the time`;
      return {
        word: cause.level === "danger" ? "Slow" : "Busy",
        title: workerTitle(identify(worst.lane), n, effect),
        namesWorkers: true,
        ...waitDetails(cause, identify, width),
        next: `Open Agents and check what else is using ${resource}.`,
        view: "Agents",
        target: lane,
      };
    }
    case "system-memory":
      return {
        word: "Slow",
        title: "This computer is short of memory, so all work runs slower",
        ...waitDetails(
          cause,
          identify,
          width,
          [
            `Tasks waited for memory ${wholePercent(v.some)} of the time ${period}.`,
          ],
          consumer ? [`${consumer} holds the most swap.`] : [],
        ),
        next: "Open Resources and reduce the work using the most memory.",
        view: "Resources",
        target: group,
      };
    case "system-cpu":
      return {
        word: "Slow",
        title: "This computer is short of CPU, so all work runs slower",
        ...waitDetails(cause, identify, width, [
          `Tasks waited for the CPU ${wholePercent(v.some)} of the time ${period}.`,
        ]),
        next: "Open Agents and sort by CPU to find the lane to pause.",
        view: "Agents",
      };
    case "service-cpu": {
      const units = cause.groups.length;
      // systemctl and journalctl take the unit name as systemd writes it,
      // escapes included.
      const [busiest] = cause.groups;
      const unit = busiest?.name ?? "";
      return {
        word: "Busy",
        title:
          units > 1
            ? `${units} services used at least ${wholePercent(v.threshold)} of a CPU core for an hour and may be stuck`
            : `${consumer} used ${wholePercent(v.hour)} of a CPU core for an hour and may be stuck`,
        ways: [
          `${consumer} averaged ${wholePercent(v.hour)} of one core over the last hour, at or above the threshold of ${wholePercent(v.threshold)}. A service stuck in a loop looks like this.`,
        ],
        next: `Check the log of ${consumer}, and restart it if it is stuck: ${shellLine(["sudo", "systemctl", "restart", unit])}`,
        // The copy key offers only the read: a restart is a step the reader
        // types after reading the log, never one the clipboard hands them.
        command: shellLine(["journalctl", "-u", unit, "--since", "1 hour ago"]),
        view: "Resources",
        target: busiest && { kind: "service", path: busiest.path },
      };
    }
    case "memory-high": {
      const groups = cause.groups.length;
      const agentsOnly = cause.groups.every(
        (g) =>
          g.name === c.agentSlice ||
          inSlice(
            "kernelPath" in g ? (g.kernelPath ?? g.path) : g.path,
            c.agentSlice,
          ),
      );
      const warned = s.groups.filter(
        (g) =>
          cause.groups.includes(g) &&
          memoryHighJudgment(g, s).judged === "warden",
      );
      const named = (of: typeof cause.groups) =>
        of.map((g) => consumerName(g, s));
      const reclaim = "Work may slow down as memory runs low.";
      // A card the warden's warnings alone raised states the warden's
      // condition, not vsys's threshold; a mixed card names which are its.
      const wardens = warned.length === groups;
      const mixed = warned.length > 0 && !wardens;
      // A mixed card names here only the groups its warden sentence omits.
      const rest = cause.groups.filter((g) => !warned.some((w) => w === g));
      return {
        word: "Busy",
        title: agentsOnly
          ? "Agents are close to their memory limit, so work may slow down"
          : "Programs are close to their memory limit, so work may slow down",
        ways: [
          wardens
            ? `The agent warden gave this warning. ${reclaim}`
            : mixed
              ? `The agent warden warns ${list(named(warned))} ${p(warned.length, "is near its memory limit", "are near their memory limits")}. ${reclaim}`
              : reclaim,
        ],
        keep: mixed
          ? laneSentence(named(rest), width, "Near the memory threshold: ")
          : laneSentence(
              named(cause.groups),
              width,
              `${p(groups, "Group", "Groups")}: `,
            ),
        next: wardens
          ? "Open Resources and reduce the work running there or raise the memory limit."
          : "Open Resources and reduce the work running there or raise Memory high.",
        view: "Resources",
        target: group,
      };
    }
    case "scrub":
      return {
        word: "Danger",
        title: `${paths} filesystem ${p(paths, "scrub reports a problem", "scrubs report problems")}`,
        ways: [mounts],
        next: "Open Storage and read the scrub report.",
        view: "Storage",
        target: first,
      };
    case "scratch":
      return {
        word: "Busy",
        title: `${paths} scratch ${p(paths, "directory exceeds", "directories exceed")} the quota: ${mounts}`,
        ways: [`Largest ${b(v.largest)} against a quota of ${b(v.quota)}.`],
        next: "Open Storage and remove the scratch directories that finished work no longer needs.",
        view: "Storage",
        target: first,
      };
    case "unconfirmed-tool": {
      const unconfirmed = cause.procs;
      // Every process is named here, never elided behind a count: this card
      // is the only place on the dashboard that names an unconfirmed process
      // at all, unlike a lane or a mount list, which still has its own
      // screen once this card's prose gives up on naming the rest.
      const names = unconfirmed
        .map(
          (proc) =>
            `${programName(proc)} (pid ${proc.pid}): ${proc.unconfirmedTool ?? ""} at ${proc.unconfirmedPath ?? "a path vsys could not read"}`,
        )
        .join(", ");
      const readable = unconfirmed.filter((proc) => proc.unconfirmedPath);
      const unread = unconfirmed.filter((proc) => !proc.unconfirmedPath);
      // A name match checked one whole executable path, where an executables
      // entry is the right, narrower fix; a scripted match (or a snapshot
      // recorded before vsys distinguished the two) checked a script path,
      // where a paths fragment stays right because the script can move.
      const readableNamed = readable.filter(
        (proc) => proc.unconfirmedMatch === "name",
      );
      const readableScripted = readable.filter(
        (proc) => proc.unconfirmedMatch !== "name",
      );
      // Named per path, not per tool: two processes can share a configured
      // name while the paths that rejected them differ, and a fragment that
      // covers one is never guaranteed to cover the other.
      const namedPaths = [
        ...new Set(
          readableNamed.map(
            (proc) => `${proc.unconfirmedPath} (${proc.unconfirmedTool ?? ""})`,
          ),
        ),
      ];
      const scriptedPaths = [
        ...new Set(
          readableScripted.map(
            (proc) => `${proc.unconfirmedPath} (${proc.unconfirmedTool ?? ""})`,
          ),
        ),
      ];
      const unreadTools = [
        ...new Set(unread.map((proc) => proc.unconfirmedTool ?? "")),
      ];
      const executablesAdvice = namedPaths.length
        ? `Open Settings, then add an executables entry to the agent-tools overlay at ${agentToolsPath} covering ${namedPaths.length === 1 ? "this executable" : "each of these executables"}: ${namedPaths.join(", ")}.`
        : "";
      const pathsAdvice = scriptedPaths.length
        ? `Open Settings, then add a paths fragment to the agent-tools overlay at ${agentToolsPath} covering ${scriptedPaths.length === 1 ? "this path" : "each of these paths"}: ${scriptedPaths.join(", ")}.`
        : "";
      const checkAdvice = unreadTools.length
        ? `vsys could not read a script path for ${unreadTools.join(", ")}, so check each such process directly, by its command line or working directory, for the real one, then open Settings and add a paths fragment covering it to the agent-tools overlay at ${agentToolsPath}.`
        : "";
      const next = [
        "No action is needed for unrelated programs. Check each path before adding it in Settings.",
        executablesAdvice,
        pathsAdvice,
        checkAdvice,
      ]
        .filter((part) => part !== "")
        .join(" ");
      return {
        word: "Unconfirmed",
        note: true,
        title:
          unconfirmed.length === 1
            ? `vsys cannot verify where ${cause.consumer} is installed`
            : `vsys cannot verify the install locations of ${unconfirmed.length} processes`,
        ways: [`${names}. vsys leaves these processes out of the agent count.`],
        next,
        command: shellLine(["cat", agentToolsPath]),
        view: "Settings",
      };
    }
  }
}
/**
 * Cards are grouped by cause, never by lane. The detail lists waits in
 * descending order and counts the workers beyond the visible rows.
 */
export function attention(
  s: Snapshot,
  c: Config,
  o: {
    basePath?: string[];
    width?: number;
  } & Ladder = {},
): Attention[] {
  const basePath = o.basePath ?? (process.env.PATH ?? "").split(":");
  const width = o.width ?? defaultDetailWidth;
  const cards = causes(s, c, o);
  if (!cards.length) return [];
  const byPid = new Map(s.procs.map((proc) => [proc.pid, proc]));
  const identify: IdentifyWorker = (worker) => workerName(worker, byPid);
  return cards.map((cause) => {
    const { word, headline, ways, keep, ...card } = copy(
      cause,
      s,
      c,
      identify,
      basePath,
      width,
    );
    return {
      id: cause.id,
      danger: cause.level === "danger",
      verdictWorthy: cause.verdictWorthy,
      headline: headline ?? `${word}: ${card.title}`,
      keep: keep ?? "",
      ...card,
      // A way written as one paragraph is that paragraph on its own.
      ways: ways.map((way) => (typeof way === "string" ? [way] : way)),
    };
  });
}
export function concernCount(items: Attention[]): number {
  return items.filter((item) => !item.note).length;
}

/** The worst cause that speaks for the machine. Housekeeping never does. */
export function verdictItem(items: Attention[]): Attention | undefined {
  return items.find((item) => item.verdictWorthy);
}
/** The verdict is the worst such cause, or a statement that nothing is wrong. */
export function verdictLine(items: Attention[], s: Snapshot): string {
  const lead = verdictItem(items);
  if (lead) return lead.headline;
  return ["cpu", "memory", "io"].some((kind) => s.system.pressure[kind])
    ? "Healthy"
    : "Health unknown: no pressure data on this kernel";
}
/**
 * A quantity vsys could not read names the interface that would have supplied
 * it, so a meter on a kernel without that interface is never merely blank.
 */
export function unread(s: Snapshot, id?: CapabilityId): string {
  const missing = s.capabilities.find((cap) => cap.id === id && !cap.available);
  const reason = missing ? capabilityReason(missing) : "";
  return reason ? `${gap}: ${reason}` : gap;
}
/** A meter as a tile: one headline number, one line of context, and the facts behind it. */
export interface TileCopy {
  label: string;
  value: string;
  detail: string;
  level: Level;
  /** Everything the meter knows, for the screen that drills into it. */
  facts: [string, string][];
}
export function meterTile(meter: Meter, s: Snapshot, c: Config): TileCopy {
  // The shared wrappers format; a capability that would have supplied a
  // missing quantity replaces their bare wording with its reason.
  // A value the meter did not state is one it could not read.
  const b = (n: number | null | undefined, id?: CapabilityId) =>
    n === null || n === undefined ? unread(s, id) : amount(n, c);
  const pc = (n: number | null | undefined, id?: CapabilityId) =>
    n === null || n === undefined ? unread(s, id) : share(n);
  const who = (value: string, id?: CapabilityId) =>
    meter.consumer
      ? `${consumerText(meter.consumer)} ${value}`.trimEnd()
      : unread(s, id);
  const v = meter.values;
  const level = meter.level;
  // The headline is time lost to waiting; the detail is how much of the
  // machine is in use. Two percentages of different things sit one line apart,
  // so each says which it is. Where neither share is read, as on a first
  // sample, saying so once fits the tile Resources draws at 100 columns unless
  // a capability reason is appended.
  if (meter.id === "cpu")
    return {
      label: "CPU wait",
      value: pc(v.system, "psi"),
      detail: [v.agents, v.desktop].every((n) => n === null || n === undefined)
        ? `in use: ${unread(s, "delegation")}`
        : `agents ${pc(v.agents, "delegation")} · desktop ${pc(v.desktop, "delegation")} of one core`,
      level,
      facts: [
        ["Time tasks waited", pc(v.system, "psi")],
        [
          "Agents",
          v.agents == null
            ? pc(v.agents, "delegation")
            : `${pc(v.agents, "delegation")} of one core`,
        ],
        [
          "Desktop",
          v.desktop == null
            ? pc(v.desktop, "delegation")
            : `${pc(v.desktop, "delegation")} of one core`,
        ],
        ["Busiest agent", who(pc(v.top, "delegation"), "delegation")],
      ],
    };
  if (meter.id === "memory")
    return {
      label: "Memory",
      value: b(v.used),
      detail: `of ${b(v.total)} · desktop swap ${b(v.swap, "delegation")}`,
      level,
      facts: [
        ["Used", `${b(v.used)} of ${b(v.total)}`],
        ["Agent page cache", b(v.cache, "delegation")],
        ["Desktop swap", b(v.swap, "delegation")],
        ["Largest", who(b(v.largest, "delegation"), "delegation")],
        ...(meter.holder === undefined
          ? []
          : [
              [
                "Most swapped",
                `${consumerText(meter.holder) || gap} ${b(v.holderSwap, "delegation")}`,
              ] as [string, string],
            ]),
      ],
    };
  if (meter.id === "disk") {
    const space =
      s.storage.mountsAvailable === false
        ? "mount information unavailable"
        : s.storage.volumes.length
          ? `${b(v.free)} free`
          : "no watched filesystems";
    return {
      label: "Disk wait",
      value: pc(v.some, "psi"),
      detail: space,
      level,
      facts: [
        [
          "Tasks waiting",
          `${pc(v.some, "psi")} · nothing runnable ${pc(v.full, "psi")}`,
        ],
        ["Least free", space],
        ["Top writer", who(`${b(v.writeRate, "io-stat")}/s`, "io-stat")],
      ],
    };
  }
  const tally = (n: number | null | undefined, noun?: string) =>
    n === null || n === undefined
      ? unread(s)
      : noun === undefined
        ? String(n)
        : count(n, noun);
  const builds = `${tally(v.builds)} of ${tally(v.cores)} cores`;
  return {
    label: "Builds",
    value: builds,
    detail: `${tally(v.linkers, "linker")} · ${tally(v.lanes, "lane")}`,
    level,
    facts: [
      ["Compile and link", builds],
      ["Linkers", tally(v.linkers)],
      ["Lanes building", tally(v.lanes)],
      ["Busiest agent", who("")],
    ],
  };
}
