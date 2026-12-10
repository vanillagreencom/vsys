import type { ScrollBoxRenderable } from "@opentui/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { OpenFiles } from "../collect/procs";
import { agentScratchDirs, scratchRoots } from "../collect/scratch";
import { attachCommand, switchCommand } from "../collect/tmux";
import type { Config } from "../config/config";
import type { TerminalOpen } from "../effect";
import {
  type LaneAction,
  type LaneIntent,
  laneIntent,
  laneTarget,
} from "../model/actions";
import { safe } from "../model/export";
import { laneRowKey, parentChain, processTree } from "../model/lanes";
import { paneSocket, programName } from "../model/naming";
import type { EngineDetail, Lane, Snapshot } from "../model/types";
import type { History } from "../store/history";
import type { LaneSample } from "../store/lane-series";
import { badgeText, laneBadge, laneLevel, lowCap } from "./agents";
import { keyLabel, screenPad } from "./chrome";
import { type Column, cell, columnGap, fit, headerText } from "./columns";
import {
  accountText,
  age,
  amount,
  blockedText,
  bucketPeaks,
  bytes,
  capText,
  gap,
  laneValue,
  percent,
  rate,
  share,
  spanLabel,
  sparkline,
} from "./format";
import { useScreenKeys } from "./keys";
import { errorText } from "./refusals";
import { firstRow, useSelection } from "./selection";
import { levelStatus, metric, scrollbar, statusColor, ui } from "./theme";
import {
  Chart,
  Detail,
  Disclosure,
  Empty,
  Field,
  gutter,
  Ink,
  Line,
  ListRow,
  nextDown,
  Section,
  Sparkline,
  Tile,
  Tiles,
  useKeepInView,
} from "./widgets";

/** How many captured lines the section shows: the tail is what is happening. */
const terminalLines = 12;
type CapturedScreen = { lines: string[] } | { error: string };
export type ReadEngineDetail = (
  rowKey: string,
  laneId: string,
) => Promise<EngineDetail>;

function TerminalScreen({
  screen,
  kind,
}: {
  screen: CapturedScreen | null;
  kind: "pane" | "terminal";
}) {
  if (!screen) return <Empty text={`Reading the ${kind}…`} />;
  if ("error" in screen)
    return (
      <Empty text={`This ${kind} could not be read: ${safe(screen.error)}`} />
    );
  if (!screen.lines.length)
    return <Empty text={`This ${kind} has drawn nothing.`} />;
  return screen.lines.slice(-terminalLines).map((line, at) => (
    <Line
      // biome-ignore lint/suspicious/noArrayIndexKey: a captured line is its position
      key={at}
      height={1}
      flexShrink={0}
      truncate
      attributes={ui.dim}
    >
      {safe(line)}
    </Line>
  ));
}

const processColumns: Column[] = [
  { label: "PID", width: 8 },
  { label: "command", width: 14 },
  { label: "CPU", width: 6, align: "right" },
  { label: "threads", width: 7, align: "right" },
  { label: "memory", width: 9, align: "right" },
];
const sections = [
  "Processes",
  "Launch",
  "Terminal",
  "Open files",
  "Actions",
] as const;
type SectionName = (typeof sections)[number];
/**
 * The selectable lines under Details. Actions sits last, so opening it adds
 * its rows below every section header and leaves the other rows where they
 * were.
 */
export type DetailRow =
  | { kind: "section"; name: SectionName }
  | { kind: "terminal" }
  | { kind: "action"; intent: LaneIntent };
/** The identity of an action's row, which a landing selects before any row is drawn. */
function actionKey(action: LaneAction): string {
  return `action:${action}`;
}
/** What tells one detail row from another, whichever kind it is. */
function detailKey(row: DetailRow): string {
  switch (row.kind) {
    case "section":
      return `section:${row.name}`;
    case "terminal":
      return "terminal";
    case "action":
      return actionKey(row.intent.action);
    default: {
      const unknown: never = row;
      throw new Error(`Unknown detail row: ${String(unknown)}`);
    }
  }
}

type ProvedEngineDetail = Extract<EngineDetail, { kind: "proved" }>;

function HerdrIdentity({
  address,
  detail,
}: {
  address: string;
  detail?: ProvedEngineDetail;
}) {
  const name = detail?.name;
  const title = name ? undefined : detail?.title;
  return (
    <>
      <Field
        label="Terminal"
        value={name ? `${address} · ${name}` : address}
        width={title ? 16 : undefined}
        wrap
      />
      {title && <Field label="Terminal title" value={title} width={16} wrap />}
    </>
  );
}

/** Who an agent is: its name, its badge, its account and where it runs. */
export function AgentIdentity({
  lane,
  snapshot,
  config: c,
  engineDetail,
}: {
  lane: Lane;
  snapshot: Snapshot;
  config: Config;
  engineDetail?: ProvedEngineDetail;
}) {
  const procs = new Map(snapshot.procs.map((p) => [p.pid, p]));
  const proc = procs.get(lane.mainPid);
  const account = accountText(lane, procs);
  const badge = laneBadge(lane, c);
  return (
    <>
      <Line height={1} flexShrink={0} truncate>
        <span attributes={ui.bold}>{safe(lane.name)}</span>
      </Line>
      {/* Its own line, wrapping: the cause names the threshold it crossed, and
          a long lane name beside it would cut that number off. */}
      {badge && (
        <Line flexShrink={0} wrapMode="word">
          <Ink color={statusColor(levelStatus(badge.level))}>
            {levelStatus(badge.level)}
          </Ink>
          {": "}
          {safe(badgeText(badge, lane, c))}
        </Line>
      )}
      <Line flexShrink={0} wrapMode="word" attributes={ui.dim}>
        {safe(
          [
            lane.tool || "no agent program",
            lane.account === null ? account : `account ${account}`,
            // The address is what a reader can act on; the raw `%N` is the
            // handle vsys acts through, and both are shown rather than one
            // standing in for the other.
            lane.address ? `pane ${lane.address}` : "",
            lane.address && lane.window ? `window ${lane.window}` : "",
            !lane.address && lane.pane ? `pane ${lane.pane}` : "",
            lane.title ? `title ${lane.title}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
        )}
      </Line>
      <Line height={1} flexShrink={0} truncate attributes={ui.dim}>
        {safe(
          `${lane.cwd || "no worktree"}${lane.branch ? `  ${lane.branch}` : ""}  ·  ${(proc?.group ?? lane.cgroup).split("/").filter(Boolean).at(-1) ?? lane.cgroup}  ·  PID ${lane.mainPid ? lane.mainPid : gap}  ·  up ${age(lane.age)}`,
        )}
      </Line>
      {lane.engine && !lane.pane && (
        <HerdrIdentity address={lane.engine.address} detail={engineDetail} />
      )}
    </>
  );
}
/** What one agent is using, as tiles. */
export function AgentTiles({
  lane,
  config: c,
  width,
}: {
  lane: Lane;
  config: Config;
  width?: number;
}) {
  return (
    <Tiles width={width}>
      <Tile
        key="CPU"
        label="CPU"
        value={share(lane.cpu)}
        level={laneLevel(lane, c)}
        detail="percent of one core"
      />
      <Tile
        key="Memory"
        label="Memory"
        value={amount(lane.rss, c)}
        level={lowCap(lane, c) ? "danger" : "ok"}
        detail={`cache ${amount(lane.cache, c)} · swap ${amount(lane.swap, c)}`}
      />
      <Tile
        key="Disk written"
        label="Disk written"
        value={rate(lane.writeRate, c)}
        detail={`read ${rate(lane.readRate, c)}`}
      />
      <Tile
        key="Tasks"
        label="Tasks"
        value={laneValue(lane, "tasks", c)}
        level={lane.state === "blocked" ? "warn" : "ok"}
        detail={blockedText(lane)}
      />
    </Tiles>
  );
}
/**
 * The selected agent beside the list, so the reader compares a row against
 * what it means without leaving the list.
 */
export function AgentSummary({
  lane,
  snapshot,
  config: c,
  width,
}: {
  lane: Lane;
  snapshot: Snapshot;
  config: Config;
  width: number;
}) {
  return (
    <box flexDirection="column" flexShrink={0} minWidth={0}>
      <AgentIdentity lane={lane} snapshot={snapshot} config={c} />
      <box height={1} flexShrink={0} />
      <AgentTiles lane={lane} config={c} width={width} />
      <box height={1} flexShrink={0} />
      <Field
        label="Limits"
        value={`memory ${capText(lane, c)} · CPU weight ${lane.cpuWeight ?? gap}`}
      />
      <Field
        label="Builds"
        value={`${
          lane.builds === null
            ? gap
            : Object.entries(lane.builds)
                .map(([kind, n]) => `${n} ${kind}`)
                .join(", ") || "none"
        } · ${lane.linkers ?? gap} linking`}
      />
      <Line
        height={1}
        flexShrink={0}
        truncate
        attributes={ui.dim}
        marginTop={1}
      >
        {`${keyLabel(c.keys.open)} opens this agent`}
      </Line>
    </box>
  );
}
/** One agent: what it is, what it uses, its history, then its processes. */
export function Agent({
  lane,
  retainedEngineStart,
  snapshot,
  history,
  config: c,
  live,
  width,
  windowMs,
  onCopy,
  onAct,
  onError,
  onCapture,
  onSwitch,
  onTerminal,
  onEngineDetail,
  onEngineJump,
  onOpenFiles,
  landing,
}: {
  lane: Lane;
  /** A live Herdr request's process start across an unread process sample. */
  retainedEngineStart?: number;
  snapshot: Snapshot;
  history: History;
  config: Config;
  live: boolean;
  width: number;
  windowMs: number;
  /**
   * The action row the detail opens on, with Actions open: the command line's
   * Stop lands here, so its command shows with its copy hint. It sets the
   * first state only.
   */
  landing?: LaneAction;
  /** Undefined when the selected row carries no command, which the shell says. */
  onCopy: (command: string | undefined) => void;
  /** Asks the shell for an action; the shell alone decides whether it runs. */
  onAct: (intent: LaneIntent) => void;
  /** Where a rejected read or switch reaches the reader, as a notice. */
  onError: (error: unknown) => void;
  /**
   * Reads what the agent's pane last drew. This changes nothing, so it is not
   * an action and does not wait on write mode.
   */
  onCapture?: (paneId: string) => Promise<string[]>;
  /**
   * Moves the reader's own tmux view to that pane. Present only when vsys is
   * itself a tmux client. A lane on another server opens a terminal instead.
   */
  onSwitch?: (paneId: string) => Promise<void>;
  /**
   * Opens a separate terminal without changing the agent's processes. Absent
   * when xdg-terminal-exec is not on PATH, and then the row copies instead.
   */
  onTerminal?: TerminalOpen;
  onEngineDetail?: ReadEngineDetail;
  onEngineJump?: (rowKey: string, laneId: string) => Promise<void>;
  /**
   * Reads the scratch files the lane's processes hold open. The read runs on
   * the process thread, so this view reads no process file itself.
   */
  onOpenFiles?: (pids: number[], dirs: string[]) => Promise<OpenFiles>;
}) {
  // Null until the process thread answers for a section open on a live
  // sample: a list never read, or one still being read, has no count, and
  // neither has a thread that could not answer.
  const [files, setFiles] = useState<
    { rows: string[] } | { error: string } | null
  >(null);
  const [loaded, setLoaded] = useState<{
    id: string;
    samples: LaneSample[];
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [seriesError, setSeriesError] = useState<string | null>(null);
  const [selection, setSelection] = useState(
    landing ? { index: 0, id: actionKey(landing) } : firstRow,
  );
  const [open, setOpen] = useState<Set<SectionName>>(
    new Set(landing ? ["Actions"] : []),
  );
  const [captured, setCaptured] = useState<{
    pane: string;
    screen: CapturedScreen;
  } | null>(null);
  const [terminalError, setTerminalError] = useState<{
    command: string;
    reason: string;
  } | null>(null);
  const scroller = useRef<ScrollBoxRenderable | null>(null);
  const proc = snapshot.procs.find((p) => p.pid === lane.mainPid);
  const engine = lane.pane ? undefined : lane.engine;
  const terminalKind = engine ? "herdr" : lane.pane ? "tmux" : null;
  const rowKey = laneRowKey(lane);
  const retainingEngine = retainedEngineStart !== undefined;
  const engineStart = proc?.start ?? retainedEngineStart;
  const engineTarget =
    live && engine && engineStart !== undefined
      ? JSON.stringify([rowKey, lane.id, lane.mainPid, engineStart])
      : null;
  const [engineReading, setEngineReading] = useState<{
    target: string;
    detail: EngineDetail;
  } | null>(null);
  const engineDetail =
    engineReading?.target === engineTarget ? engineReading.detail : null;
  const verifiedEngine =
    engineDetail?.kind === "proved" ? engineDetail : undefined;
  const engineJump = verifiedEngine ? onEngineJump : undefined;
  // The reply belongs to this live detail and process instance.
  useEffect(() => {
    setEngineReading(null);
    if (engineTarget === null || !onEngineDetail) return;
    let current = true;
    const finish = (detail: EngineDetail) => {
      if (current) setEngineReading({ target: engineTarget, detail });
    };
    void onEngineDetail(rowKey, lane.id).then(finish, (error: unknown) =>
      finish({ kind: "identity", reason: errorText(error) }),
    );
    return () => {
      current = false;
    };
  }, [engineTarget, onEngineDetail, rowKey, lane.id]);
  const switches = onSwitch !== undefined && !lane.elsewhere;
  const server = paneSocket(proc);
  // An attach goes by socket path, and a stopped server's path may be served
  // by a newer one holding the same `%N` for another pane, so only a server
  // the model found running is attached to. Null where the row offers nothing
  // to run: no Enter, and nothing to copy.
  const terminalCommand =
    terminalKind !== "tmux" || lane.self !== "no"
      ? null
      : switches
        ? switchCommand(lane.pane)
        : lane.server === "running"
          ? attachCommand(lane.pane, server)
          : null;
  // Without an opener the command is the row's whole answer, so it is drawn
  // where it can wrap, as a failed launch draws it: a truncated row would cut
  // it, and the copy notice says the command stays on screen.
  const terminalReason =
    terminalCommand !== null && !switches && !onTerminal
      ? `${keyLabel(c.keys.open)} copies the command`
      : terminalError?.command === terminalCommand
        ? terminalError.reason
        : null;
  const members = snapshot.procs.filter((p) => lane.pids.includes(p.pid));
  const filesOpen = open.has("Open files");
  useEffect(() => {
    if (!live || retainingEngine || !filesOpen || !onOpenFiles) {
      setFiles(null);
      return;
    }
    const dirs = scratchRoots(
      c.scratchDirs,
      agentScratchDirs(snapshot.procs),
    ).map((root) => root.path);
    let current = true;
    onOpenFiles(lane.pids, dirs)
      .then((opened) => {
        if (current)
          setFiles({
            rows: [
              ...opened.files.map((f) => `${f.pid}: ${f.path}`),
              ...opened.errors.map((e) => `${e.source}: ${e.message}`),
            ],
          });
      })
      .catch((error: unknown) => {
        // A thread that could not answer says why, never an empty list that
        // reads as no file open.
        if (current) setFiles({ error: errorText(error) });
      });
    return () => {
      current = false;
    };
  }, [
    lane.pids,
    snapshot.procs,
    c.scratchDirs,
    live,
    retainingEngine,
    filesOpen,
    onOpenFiles,
  ]);
  const terminalOpen = open.has("Terminal");
  // A pane vsys could read: the lane has one, it belongs to the server vsys
  // talks to, and vsys settled it is not the pane it draws in, which is read
  // as the one answer permitting a read rather than the absence of `yes`,
  // since `unknown` is a pane vsys may be drawing in. One answer for the
  // effect below and for every message the section draws, the captured text
  // included, so a term added here can never close the messages while leaving
  // the read open. The text needs it because the effect clears it a commit
  // after the answer changes: raw, it draws under the refusal replacing it.
  const readable =
    terminalKind === "tmux" &&
    !lane.elsewhere &&
    lane.server !== "stopped" &&
    lane.self === "no";
  // The sample time is in the dependency list because it is the reason this
  // reads again: a terminal that only draws what it drew when the reader
  // opened it is not a terminal. The body has no other use for it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the sample time is the clock
  useEffect(() => {
    if (!terminalOpen || !onCapture || !readable || !live) {
      setCaptured(null);
      return;
    }
    let current = true;
    onCapture(lane.pane)
      .then((lines) => {
        if (current) setCaptured({ pane: lane.pane, screen: { lines } });
      })
      .catch((error: unknown) => {
        // A pane that has gone away says so in the server's own words, which
        // is a reader's only clue; an empty box would read as an idle agent.
        if (current)
          setCaptured({
            pane: lane.pane,
            screen: { error: errorText(error) },
          });
      });
    return () => {
      current = false;
    };
  }, [terminalOpen, onCapture, readable, live, lane.pane, snapshot.time]);
  useEffect(() => {
    let current = true;
    setSeriesError(null);
    setLoading(true);
    void history
      .laneWindows([lane.id], snapshot.time, windowMs)
      .then((series) => {
        const values = series.get(lane.id);
        if (!values) throw new Error("The store answered without this lane");
        if (current) {
          setLoaded({ id: lane.id, samples: values });
          setLoading(false);
        }
      })
      .catch((error) => {
        // A read that could not be taken leaves no series: the one loaded for
        // an earlier sample is not this window, and drawn against this one
        // its newest columns would read as sampled and empty.
        if (current) {
          setLoaded(null);
          setSeriesError(
            error instanceof Error
              ? `${error.name}: ${errorText(error)}`
              : String(error),
          );
          setLoading(false);
        }
      });
    return () => {
      current = false;
    };
  }, [history, lane.id, snapshot.time, windowMs]);
  const owner = snapshot.lanes.find((row) => row.id === lane.id);
  const target = retainingEngine
    ? null
    : owner && laneTarget(owner, c, snapshot.procs);
  const detailSections = retainingEngine ? (["Terminal"] as const) : sections;
  const rows: DetailRow[] = [
    ...detailSections.flatMap((name): DetailRow[] =>
      name === "Terminal" &&
      terminalOpen &&
      (terminalKind === "herdr" ? engineJump : terminalKind === "tmux" && live)
        ? [{ kind: "section", name }, { kind: "terminal" }]
        : [{ kind: "section", name }],
    ),
    ...(open.has("Actions") && target
      ? target.actions.map(
          (action) =>
            ({ kind: "action", intent: laneIntent(action, target) }) as const,
        )
      : []),
  ];
  // The terminal row comes and goes with the sample, above every row after
  // it, so the selection follows its row rather than its number.
  const { selected, choose, move } = useSelection(
    rows.map(detailKey),
    selection,
    setSelection,
  );
  // The sections open and close and the pane fills asynchronously, so what sits
  // above the selected row moves without the selection moving.
  useKeepInView(scroller, `detail-${selected}`, landing !== undefined);
  useScreenKeys((name) => {
    if (name === c.keys.down || name === "down") {
      move((from) => nextDown(rows.length, from));
      return true;
    }
    if (name === c.keys.up || name === "up") {
      move((from) => Math.max(0, from - 1));
      return true;
    }
    if (name === c.keys.open) {
      openRow(selected);
      return true;
    }
    if (name === c.keys.copy) {
      const row = rows[selected];
      onCopy(
        row?.kind === "action"
          ? row.intent.text
          : // A switch to the pane the reader is in moves nothing, and one to
            // a pane that may be it is a move vsys cannot promise, so neither
            // gets a command to hand them, nor does a pane on a server vsys
            // cannot show is running.
            row?.kind === "terminal"
            ? (terminalCommand ?? undefined)
            : undefined,
      );
      return true;
    }
    return false;
  });
  /**
   * One row, two answers. Inside the server that holds the pane vsys moves the
   * reader's own view; outside it xdg-terminal-exec opens a terminal attached
   * to the pane, when the model found that pane's server running. Neither
   * changes the agent's process or cgroup, so both bypass write mode. Without
   * xdg-terminal-exec the row says so and Enter copies the command.
   */
  const goToTerminal = () => {
    if (engineJump) {
      void engineJump(rowKey, lane.id).catch(onError);
      return;
    }
    // tmux moves a client to the pane it is already in by doing nothing, so
    // the row states that instead of asking for a move that cannot happen.
    // A pane vsys could not decide about is left alone for the same reason:
    // it may be that pane, and vsys cannot say which move it is asking for.
    // A server vsys cannot show is running gets no attach either.
    if (terminalCommand === null) return;
    // A switch rejects when the pane has gone, the server stopped or the
    // target is not one it holds. Dropped, the reader pressed a key, nothing
    // moved, and nothing said why.
    if (switches) {
      void onSwitch(lane.pane).catch(onError);
      return;
    }
    if (!onTerminal) {
      onCopy(terminalCommand);
      return;
    }
    setTerminalError(null);
    void onTerminal(lane.pane, server).catch((error: unknown) =>
      setTerminalError({
        command: terminalCommand,
        reason: `Terminal could not open: ${errorText(error)}`,
      }),
    );
  };
  const toggle = (name: SectionName) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  /**
   * Open the row at `index`, which chooses it: the one answer to what opening
   * a row does, for Enter and for the mouse alike.
   */
  const openRow = (index: number) => {
    const row: DetailRow | undefined = rows[index];
    if (row === undefined) return;
    choose(index);
    switch (row.kind) {
      case "section":
        toggle(row.name);
        return;
      case "terminal":
        goToTerminal();
        return;
      case "action":
        onAct(row.intent);
        return;
      default: {
        const unknown: never = row;
        throw new Error(`Unknown detail row: ${String(unknown)}`);
      }
    }
  };
  /**
   * One detail row, whichever kind it is. Its identity, its scroll target,
   * its marker and what opening it does are decided here once, so a kind
   * added later carries them without anyone remembering them.
   */
  const detailRow = (
    row: DetailRow,
    i: number,
    line: ReactNode,
    { indent, under }: { indent?: number; under?: ReactNode } = {},
  ) => (
    <ListRow
      key={detailKey(row)}
      id={`detail-${i}`}
      selected={selected === i}
      indent={indent}
      onOpen={() => openRow(i)}
      under={under}
    >
      {line}
    </ListRow>
  );
  const chartWidth = Math.max(10, width - 4 - gutter);
  const samples = loaded?.id === lane.id ? loaded.samples : [];
  const peaks = (key: Exclude<keyof LaneSample, "time">) =>
    bucketPeaks(
      samples,
      snapshot.time - windowMs,
      snapshot.time,
      chartWidth,
      (sample) => sample[key],
    );
  const cpuPeaks = peaks("cpu");
  const rssPeaks = peaks("rss");
  const top = (values: (number | null)[], floor: number) =>
    Math.max(floor, ...values.map((v) => v ?? 0));
  const cpuTop = top(cpuPeaks, 100);
  const rssTop = top(rssPeaks, 1);
  const kinds =
    lane.builds === null
      ? gap
      : Object.entries(lane.builds)
          .map(([kind, n]) => `${n} ${kind}`)
          .join(", ");
  const unique =
    files !== null && "rows" in files ? [...new Set(files.rows)] : null;
  const tree = processTree(members);
  const count = (name: SectionName) =>
    name === "Processes"
      ? tree.length
      : name === "Open files"
        ? unique?.length
        : undefined;
  return (
    <scrollbox
      ref={scroller}
      flexGrow={1}
      minHeight={0}
      scrollY
      scrollbarOptions={scrollbar}
      contentOptions={{ flexShrink: 0 }}
    >
      <box flexDirection="column" flexShrink={0} paddingX={screenPad}>
        {retainingEngine ? (
          <>
            <Line attributes={ui.bold}>{safe(lane.name)}</Line>
            {engine && (
              <HerdrIdentity address={engine.address} detail={verifiedEngine} />
            )}
            <Empty text="Process data is unavailable." />
          </>
        ) : (
          <AgentIdentity
            lane={lane}
            snapshot={snapshot}
            config={c}
            engineDetail={verifiedEngine}
          />
        )}
        {!terminalOpen && engineDetail?.kind === "identity" && (
          <Empty text={safe(engineDetail.reason)} />
        )}
        <box height={1} flexShrink={0} />
        {!retainingEngine && (
          <>
            <AgentTiles lane={lane} config={c} width={width - 4} />
            <box height={1} flexShrink={0} />
            <Field
              label="Limits"
              value={`memory ${capText(lane, c)} · CPU weight ${lane.cpuWeight ?? gap} · make jobs ${lane.jobsKnown ? (lane.jobs ?? "not set") : gap} · jobserver ${lane.jobsKnown ? (lane.jobserver ?? "not set") : gap}`}
            />
            <Field
              label="Builds"
              value={`${kinds || "none"} · ${lane.linkers ?? gap} linking · ${lane.sccache ?? gap} sccache clients`}
            />
            <box height={1} flexShrink={0} />
          </>
        )}
        {seriesError && (
          <Line>
            <Ink color={statusColor("Error")}>Error</Ink>
            {": "}
            {safe(seriesError)}
          </Line>
        )}
        {loading && !samples.length && (
          <Line attributes={ui.dim}>Loading history</Line>
        )}
        {/* With the read failed there is no series, and a chart of none
            would draw the window as sampled and empty. */}
        {!seriesError && (
          <>
            <Chart
              title={`CPU · percent of one core · ${spanLabel(cpuPeaks, windowMs)}`}
              values={cpuPeaks}
              height={3}
              max={cpuTop}
              top={percent(cpuTop)}
              color={metric.cpu}
            />
            <Chart
              title="Memory"
              values={rssPeaks}
              height={3}
              max={rssTop}
              top={bytes(rssTop, c)}
              color={metric.memory}
            />
            {(
              [
                ["CPU wait", "pressure", metric.cpu],
                ["Memory wait", "memoryPressure", metric.memory],
                ["Disk wait", "ioPressure", metric.disk],
              ] as const
            ).map(([label, key, color]) => (
              <Line key={key} height={1} flexShrink={0} truncate>
                <span attributes={ui.dim}>{fit(label, gutter)}</span>
                <Sparkline
                  marks={sparkline(peaks(key), chartWidth, c.sparkline)}
                  color={color}
                />
              </Line>
            ))}
          </>
        )}
        <Section title="Details" width={width - 4} />
        {rows.map((row, i) =>
          row.kind === "terminal"
            ? detailRow(
                row,
                i,
                <>
                  {terminalKind === "herdr" ? (
                    <Ink color={ui.accent}>{fit("Go to terminal", 16)}</Ink>
                  ) : (
                    fit("Go to terminal", 16)
                  )}
                  <span attributes={ui.dim}>
                    {safe(
                      terminalKind === "herdr" && engine
                        ? `attaches this terminal to ${engine.address}`
                        : lane.self === "yes"
                          ? "this is the terminal you are reading in"
                          : lane.self === "unknown"
                            ? "vsys cannot tell whether this is the terminal you are reading in"
                            : switches
                              ? `moves this terminal to ${lane.address || lane.pane}`
                              : lane.server === "stopped"
                                ? "the tmux server this agent ran in has stopped"
                                : lane.server === "unknown"
                                  ? "vsys cannot confirm this pane's tmux server is running"
                                  : onTerminal
                                    ? `opens a new terminal on ${lane.address || lane.pane}`
                                    : "xdg-terminal-exec is not on PATH",
                    )}
                  </span>
                </>,
                {
                  indent: 3,
                  under: terminalReason && terminalCommand && (
                    <Detail>
                      <Line marginTop={1} flexShrink={0} wrapMode="word">
                        {safe(`${terminalReason} · run: ${terminalCommand}`)}
                      </Line>
                    </Detail>
                  ),
                },
              )
            : row.kind === "action"
              ? detailRow(
                  row,
                  i,
                  <>
                    <Ink color={statusColor(row.intent.action)}>
                      {fit(row.intent.action, 8)}
                    </Ink>
                    <span>
                      {row.intent.action === "Freeze"
                        ? "pauses every process in this agent"
                        : row.intent.action === "Thaw"
                          ? "resumes every process in this agent"
                          : "ends the scope"}
                    </span>
                  </>,
                  {
                    indent: 3,
                    under: selected === i && (
                      <Detail>
                        <Line
                          marginTop={1}
                          flexShrink={0}
                          wrapMode="word"
                          fg={ui.accent}
                        >
                          {safe(row.intent.text)}
                        </Line>
                        <Line
                          marginTop={1}
                          flexShrink={0}
                          wrapMode="word"
                          attributes={ui.dim}
                        >
                          {keyLabel(c.keys.copy)} copies the command.
                        </Line>
                      </Detail>
                    ),
                  },
                )
              : detailRow(
                  row,
                  i,
                  <Disclosure
                    open={open.has(row.name)}
                    name={row.name}
                    count={count(row.name)}
                  />,
                  {
                    under: open.has(row.name) && (
                      <Detail>
                        {row.name === "Processes" && (
                          <>
                            <Line height={1} truncate attributes={ui.dim}>
                              {`${headerText(processColumns)}${columnGap}directory`}
                            </Line>
                            {tree.map(({ proc: p, depth }) => (
                              <Line key={p.pid} height={1} truncate>
                                {safe(
                                  `${processColumns.map((column, index) => cell(column, [String(p.pid), `${"  ".repeat(depth)}${programName(p)}`, percent(p.cpuPercent), String(p.threads), bytes(p.rss, c)][index] ?? gap)).join(columnGap)}${columnGap}${p.cwd ?? gap}`,
                                )}
                              </Line>
                            ))}
                            {!tree.length && (
                              <Empty text="No process in this sample." />
                            )}
                          </>
                        )}
                        {row.name === "Terminal" && engine && (
                          <>
                            <Field
                              label="Herdr core"
                              value={engine.core}
                              wrap
                            />
                            {!live ? (
                              <Empty text="A terminal is read live; this is a past sample." />
                            ) : !onEngineDetail ? (
                              <Empty text="Reading this terminal is unavailable." />
                            ) : engineTarget === null ? (
                              <Empty text="The agent process is missing from this sample." />
                            ) : engineDetail?.kind === "identity" ? (
                              <Empty text={safe(engineDetail.reason)} />
                            ) : (
                              <TerminalScreen
                                screen={engineDetail}
                                kind="terminal"
                              />
                            )}
                          </>
                        )}
                        {row.name === "Terminal" && !engine && (
                          <>
                            {!lane.pane && (
                              <Empty text="This agent exported no pane address, so vsys cannot find its terminal." />
                            )}
                            {/* `%9` is unique per tmux server, so the server this
                          vsys reads holds a `%9` of its own: reading or
                          switching would reach a stranger's pane. */}
                            {lane.pane &&
                              lane.elsewhere &&
                              lane.server !== "stopped" && (
                                <Empty text="This pane belongs to a different tmux server, which vsys is not talking to." />
                              )}
                            {/* The server that handed out this handle is gone,
                          and whichever one answers on its socket now gives the
                          same handle to another pane. */}
                            {lane.pane && lane.server === "stopped" && (
                              <Empty text="The tmux server this pane belonged to has stopped, so vsys is not reading it." />
                            )}
                            {/* Reading it would draw this screen inside itself, and
                          one copy deeper on every sample after that. Live
                          only: `self` was read when the sample was taken, and
                          the vsys that took an older one may have been drawing
                          somewhere else entirely. */}
                            {lane.self === "yes" && live && (
                              <Empty text="vsys is drawing in this pane, so what it holds is this screen." />
                            )}
                            {/* vsys could not settle this lane's target against
                          its own pane. Claiming it draws in this one would be
                          evidence vsys does not have, and reading it is the
                          mistake the whole section exists to avoid. */}
                            {lane.self === "unknown" && live && (
                              <Empty text="vsys cannot tell whether this pane is its own, so it is not reading it." />
                            )}
                            {/* A pane holds what it holds now, so reading one inside
                          a view of an older sample would put the present
                          inside the past. Said here rather than blamed on the
                          server, which is reachable. */}
                            {lane.pane && !lane.elsewhere && !live && (
                              <Empty text="A pane is read live; this is a past sample." />
                            )}
                            {readable && live && !onCapture && (
                              <Empty text="Reading a pane needs a tmux server this vsys can reach." />
                            )}
                            {readable && live && onCapture && (
                              <TerminalScreen
                                screen={
                                  captured?.pane === lane.pane
                                    ? captured.screen
                                    : null
                                }
                                kind="pane"
                              />
                            )}
                          </>
                        )}
                        {row.name === "Launch" && (
                          <>
                            <Field
                              label="Cgroup"
                              value={proc?.group ?? lane.cgroup}
                            />
                            <Field
                              label="Command"
                              value={proc?.command.join(" ") ?? gap}
                            />
                            <Field
                              label="Executable"
                              value={proc?.executable ?? gap}
                            />
                            <Field
                              label="Environment"
                              value={
                                proc?.envAvailable === false
                                  ? gap
                                  : Object.entries(proc?.env ?? {})
                                      .map(([k, v]) => `${k}=${v}`)
                                      .join(" ") ||
                                    "none of the watched variables"
                              }
                            />
                            <Line
                              height={1}
                              truncate
                              attributes={ui.dim}
                              marginTop={1}
                            >
                              Started by
                            </Line>
                            {proc &&
                              parentChain(proc, snapshot.procs).map((p) => (
                                <Line key={p.pid} height={1} truncate>
                                  {safe(
                                    `${fit(String(p.pid), 8)} ${p.executable ?? gap}  ${p.command.join(" ")}`,
                                  )}
                                </Line>
                              ))}
                          </>
                        )}
                        {row.name === "Open files" &&
                          (live ? (
                            files !== null && "error" in files ? (
                              <Empty
                                text={`Open files could not be read: ${safe(files.error)}`}
                              />
                            ) : unique === null ? (
                              <Empty text="Reading open files…" />
                            ) : unique.length ? (
                              unique.map((file) => (
                                <Line key={file} height={1} truncate>
                                  {safe(file)}
                                </Line>
                              ))
                            ) : (
                              <Empty text="No scratch file is open." />
                            )
                          ) : (
                            <Empty text="Open files are read live; this is a past sample." />
                          ))}
                        {row.name === "Actions" &&
                          (target === null ? (
                            <Empty text="This agent runs in no systemd scope vsys can address, so it has no actions." />
                          ) : (
                            <Line height={1} truncate attributes={ui.dim}>
                              {c.writeMode
                                ? `${keyLabel(c.keys.open)} runs the selected action after a confirmation`
                                : `Write mode is off`}
                            </Line>
                          ))}
                      </Detail>
                    ),
                  },
                ),
        )}
        <Line
          height={1}
          flexShrink={0}
          truncate
          attributes={ui.dim}
          marginTop={1}
        >
          {`${keyLabel(c.keys.open)} opens a section · ${keyLabel(c.keys.copy)} copies a command · ${keyLabel(c.keys.back)} back to the list`}
        </Line>
      </box>
    </scrollbox>
  );
}
