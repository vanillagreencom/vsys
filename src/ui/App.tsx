import {
  useKeyboard,
  useRenderer,
  useTerminalDimensions,
} from "@opentui/react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { OpenFiles } from "../collect/procs";
import type { Config } from "../config/config";
import { keyName } from "../config/keys";
import type { TerminalOpen } from "../effect";
import {
  type LaneAction,
  type LaneCommand,
  type LaneIntent,
  type LaneResolution,
  laneIntent,
  laneTarget,
  resolveIntent,
} from "../model/actions";
import { agentRows, laneRowKey } from "../model/lanes";
import { laneText } from "../model/naming";
import type { Lane, Snapshot } from "../model/types";
import { type Level, processesUnread } from "../model/verdict";
import type { History } from "../store/history";
import type { ReadEngineDetail } from "./agent";
import { Agents } from "./agents";
import { attention, concernCount, type Target, verdictItem } from "./attention";
import { Builds } from "./builds-screen";
import {
  Confirm,
  detailWidth,
  Footer,
  Header,
  Help,
  keyLabel,
  screenWidth,
  tabsFitOneRow,
  type View,
  viewKey,
  views,
} from "./chrome";
import { type Output, osc52 } from "./clipboard";
import { count } from "./format";
import { Home, homeTarget, recentChanges } from "./home";
import { type KeyHandler, KeyProvider } from "./keys";
import { errorText } from "./refusals";
import { homeRegions, jumpKeys, storageRegions } from "./regions";
import { Resources } from "./resources";
import { Retained } from "./retained";
import { Settings } from "./settings-screen";
import { Storage } from "./storage-screen";
import { ui } from "./theme";
import { Timeline, windowAt, windows } from "./timeline-screen";
import { Line, Toast } from "./widgets";

/** A slow initial source cannot leave the terminal without a quit handler. */
export function Waiting({
  quitKey,
  onQuit,
}: {
  quitKey: string;
  onQuit: () => void;
}) {
  useKeyboard((key) => {
    const name = keyName(key);
    if (name === quitKey || name === "ctrl+c") onQuit();
  });
  return (
    <box flexDirection="column" padding={1}>
      <Line attributes={ui.bold}>vsys</Line>
      <Line attributes={ui.dim}>Reading system data</Line>
      <Line attributes={ui.dim}>{`${quitKey} or ctrl+c quits`}</Line>
    </box>
  );
}
/** How long a notice stays on screen. */
const toastMs = 6000;
export interface AppProps {
  snapshot: Snapshot;
  history: History;
  config: Config;
  /** The file an edit here will save to. */
  settingsPath: string;
  onSave: (c: Config) => Promise<void>;
  onQuit: () => void;
  onExport: (s: Snapshot, format: "json" | "markdown") => Promise<string>;
  /** Runs one confirmed action. The shell reaches it only in write mode. */
  onAction: (command: LaneCommand) => Promise<void>;
  /**
   * Reads what an agent's tmux pane last drew, and moves the reader's own view
   * to it. Both read or move a view rather than touching a process, so neither
   * waits on write mode. `onSwitch` is absent when vsys runs outside the tmux
   * server holding the pane; onTerminal opens a separate terminal there, and
   * is absent when xdg-terminal-exec is not on PATH.
   */
  onCapture?: (paneId: string) => Promise<string[]>;
  onSwitch?: (paneId: string) => Promise<void>;
  onTerminal?: TerminalOpen;
  onEngineDetail?: ReadEngineDetail;
  onEngineJump?: (rowKey: string, laneId: string) => Promise<void>;
  /**
   * Reads the scratch files a lane's processes hold open, off the thread
   * that draws. The agent detail asks only on a live sample.
   */
  onOpenFiles?: (pids: number[], dirs: string[]) => Promise<OpenFiles>;
  /** Where the clipboard escape goes: the process output stream. */
  output: Output;
  /**
   * The lane the command line asked to open, by its systemd scope, and
   * whether to open its Stop confirmation. It sets the first view only.
   */
  start?: { scope: string; stop: boolean };
}
/** The views that show a past sample while one is pinned. */
const pinnable: View[] = ["Agents", "Resources", "Builds", "Storage"];
/** Why the line a reader confirmed is not the line the machine would run. */
const stale: Record<
  Exclude<LaneResolution["state"], "ready">,
  (intent: LaneIntent) => string
> = {
  ended: (i) => `${i.scope} ended while the confirmation was open`,
  replaced: (i) => `Another process holds ${i.scope} now`,
  unaddressable: (i) => `${i.scope} is no longer a scope vsys can address`,
  changed: (i) => `${i.scope} no longer runs the line you confirmed`,
};
/**
 * The keys each screen handles, so a footer never names one the screen
 * ignores. The agent detail is its own entry because it takes none of the
 * list's keys and adds a way back.
 */
/**
 * What each screen's footer offers. A screen names only keys it acts on,
 * which `App.test.tsx` holds it to by pressing every one of them.
 */
export const hints: Record<
  View | "Agent" | "AgentGone",
  (c: Config) => [string, string][]
> = {
  Home: (c) => [
    ["↑↓←→", "select"],
    [c.keys.next, "region"],
    [jumpKeys(homeRegions, c.keys), "jump"],
    [c.keys.open, "open"],
    [c.keys.hold, "hold order"],
    [c.keys.copy, "copy"],
  ],
  Agents: (c) => [
    ["↑↓", "select"],
    [c.keys.open, "open"],
    [c.keys.search, "find"],
    [c.keys.details, "table"],
    [c.keys.hold, "hold order"],
  ],
  Agent: (c) => [
    ["↑↓", "select"],
    [c.keys.open, "open"],
    [c.keys.copy, "copy"],
    [c.keys.back, "back"],
  ],
  /**
   * The agent that was open has left the sample. That screen is one sentence
   * saying so, and it acts on Back and nothing else, so Back is all the
   * footer offers.
   */
  AgentGone: (c) => [[c.keys.back, "back"]],
  Resources: (c) => [
    ["↑↓", "select"],
    ["PgUp/PgDn", "fields"],
    [c.keys.details, "all groups"],
  ],
  Builds: (c) => [
    ["↑↓", "select"],
    [c.keys.open, "processes"],
    [c.keys.hold, "hold order"],
  ],
  // A Storage row shows its detail under the selection, so moving the
  // selection and moving between its lists are the whole of what the reader
  // does here. Enter has nothing to act on, and a hint for it would be a
  // promise the screen cannot keep.
  Storage: (c) => [
    ["↑↓←→", "select"],
    [c.keys.next, "region"],
    [jumpKeys(storageRegions, c.keys), "jump"],
    [c.keys.copy, "copy"],
  ],
  Timeline: (c) => [
    ["←→", "time"],
    ["PgUp/PgDn", "detail"],
    [c.keys.window, "window"],
    [c.keys.pin, "pin"],
  ],
  Settings: (c) => [
    ["↑↓", "select"],
    [c.keys.open, "edit"],
    [c.keys.search, "find"],
    [c.keys.copy, "copy"],
  ],
};

/** The shell: one keyboard subscription, the tabs, and the current screen. */
export function App({
  snapshot,
  history,
  config: c,
  settingsPath,
  onSave,
  onQuit,
  onExport,
  onAction,
  onCapture,
  onSwitch,
  onTerminal,
  onEngineDetail,
  onEngineJump,
  onOpenFiles,
  output,
  start,
}: AppProps) {
  const renderer = useRenderer();
  const [view, setView] = useState<View>("Home");
  /**
   * The Home row the reader chose, and the item that row named. Home's rows
   * prepend, so a row number alone names a different item one sample later.
   * It is held here rather than in the screen because it outlives the screen:
   * leaving Home and returning must land where the reader was.
   */
  const [homeSelection, setHomeSelection] = useState<{
    index: number;
    id: string | null;
  }>({ index: 0, id: null });
  const [openAgent, setOpenAgent] = useState<{
    rowKey: string;
    laneId: string;
  } | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [pinned, setPinned] = useState<Snapshot | null>(null);
  const [windowIndex, setWindowIndex] = useState(0);
  const [help, setHelp] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [confirming, setConfirming] = useState<LaneIntent | null>(null);
  // The action row the command line's lane lands on. The reader's own
  // navigation clears it, so a detail they open later starts at its top.
  const [landing, setLanding] = useState<LaneAction | null>(null);
  const [toast, setToast] = useState<{ text: string; level: Level } | null>(
    null,
  );
  const handlers = useRef(new Set<KeyHandler>()).current;
  const { width, height } = useTerminalDimensions();
  const shown = pinned ?? snapshot;
  const selectedLane = openAgent
    ? agentRows(shown).find(
        (lane) =>
          lane.id === openAgent.laneId && laneRowKey(lane) === openAgent.rowKey,
      )
    : undefined;
  const liveSelection = view === "Agents" && !pinned ? openAgent : null;
  const processUnread = processesUnread(snapshot);
  const lastEngine = useRef<{
    selection: NonNullable<typeof openAgent>;
    lane: Lane;
    start: number;
  } | null>(null);
  const retainedEngine =
    processUnread && lastEngine.current?.selection === liveSelection
      ? lastEngine.current
      : null;
  // A total read failure cannot settle the selected Herdr process. Keep only
  // the opened instance through that gap, and clear it when leaving live detail.
  useEffect(() => {
    if (liveSelection && processUnread) return;
    const start =
      selectedLane?.engine && !selectedLane.pane
        ? snapshot.procs.find((proc) => proc.pid === selectedLane.mainPid)
            ?.start
        : undefined;
    lastEngine.current =
      liveSelection && selectedLane && start !== undefined
        ? { selection: liveSelection, lane: selectedLane, start }
        : null;
  }, [liveSelection, processUnread, selectedLane, snapshot.procs]);
  const agentDetail = openAgent && {
    lane: selectedLane ?? retainedEngine?.lane,
    retainedEngineStart: selectedLane ? undefined : retainedEngine?.start,
  };
  const issues = attention(snapshot, c, { width: detailWidth(width) });
  const windowMs = windowAt(windowIndex);
  // Kept across samples, so a draw reads what arrived since the last one
  // rather than copying the window.
  const retained = useRef(new Retained()).current.read(
    history,
    snapshot.time,
    windowMs,
    c.historyHours * 3600000,
  );
  const notice = useCallback(
    (text: string, level: Level = "ok") => setToast({ text, level }),
    [],
  );
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), toastMs);
    return () => clearTimeout(timer);
  }, [toast]);
  // A serious cause that was not there a sample ago is announced once, on
  // screen and to the terminal, whichever view is open.
  // Alerts opened since the dashboard started, so a reader returning to it
  // sees how much happened while they were away.
  const [opened, setOpened] = useState(0);
  const counted = useRef<number | null>(null);
  useEffect(() => {
    // Count only alerts newer than the last sample; scanning the full retained
    // window would make every sample pay for old data.
    const since = counted.current;
    // A clock stepped back hands over frames at or before the counted time.
    // Following them would count stored alerts again as the clock recovers.
    if (since !== null && snapshot.time <= since) return;
    counted.current = snapshot.time;
    if (since === null) return;
    const fresh = history
      .eventsAfter(since, snapshot.time)
      .filter((event) => event.kind === "alert-open").length;
    if (fresh) setOpened((n) => n + fresh);
  }, [history, snapshot.time]);
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    const ids = new Set(issues.map((item) => item.id));
    const previous = seen.current;
    seen.current = ids;
    if (!previous) return;
    const fresh = issues.find((item) => item.danger && !previous.has(item.id));
    if (fresh) {
      setToast({ text: fresh.headline, level: "danger" });
      renderer.triggerNotification(fresh.headline, "vsys");
    }
  }, [issues, renderer]);
  const report = (error: unknown) => notice(errorText(error), "danger");
  const navigate = (next: View) => {
    setLanding(null);
    setView(next);
    setHelp(false);
  };
  const selectAgent = (lane: Lane | null) =>
    setOpenAgent(lane && { rowKey: laneRowKey(lane), laneId: lane.id });
  const openLane = (laneId: string, rowKey?: string) => {
    const rows = agentRows(snapshot).filter((lane) => lane.id === laneId);
    const physical = snapshot.lanes.find((lane) => lane.id === laneId);
    const row =
      rows.find((lane) => laneRowKey(lane) === rowKey) ??
      rows.find((lane) => lane.mainPid === physical?.mainPid) ??
      rows[0];
    setPinned(null);
    selectAgent(row ?? null);
    setView("Agents");
  };
  /**
   * A card names one row; opening it lands on that row. The destination clears
   * the target as it takes it, so opening the same card twice lands twice.
   */
  const openCard = (view: View | "Timeline", at: Target | undefined) => {
    if (at?.kind === "lane") {
      openLane(at.id, at.rowKey);
      return;
    }
    setPinned(null);
    // A card naming no lane points at the list. An agent left open earlier
    // would render its own detail instead, so the card would land on a screen
    // it never named.
    if (view === "Agents") selectAgent(null);
    setTarget(at ?? null);
    navigate(view);
  };
  const clearTarget = useCallback(() => setTarget(null), []);
  const copy = (command: string | undefined) => {
    if (command === undefined) {
      notice("This row has no command to copy", "warn");
      return;
    }
    output.write(osc52(command));
    // OSC 52 is a request to the terminal, not a write vsys can confirm, so
    // the notice says where the text was sent and what silence means.
    notice(
      "Copied to the clipboard through the terminal. A terminal ignoring OSC 52 leaves the clipboard unchanged; the command stays on screen.",
    );
  };
  // vsys reads system state unless the reader turns write mode on, and an
  // action always addresses the live machine. Both refusals sit above the one
  // call that reaches an effect, so no screen arrives at it by another route,
  // and the confirmation stands between it and the effect.
  const actionAllowed = (intent: LaneIntent) => {
    if (pinned) {
      notice(
        `Pinned sample · ${intent.scope} may be gone or its name reused · ${keyLabel(c.keys.pin)} shows live data`,
        "warn",
      );
      return false;
    }
    if (!c.writeMode) {
      notice(
        `Write mode is off · ${keyLabel(c.keys.copy)} copies the command to run yourself`,
        "warn",
      );
      return false;
    }
    return true;
  };
  const act = (intent: LaneIntent) => {
    if (!actionAllowed(intent)) return;
    setConfirming(intent);
  };
  // The command line's lane opens on the first sample alone, before the reader
  // can act, so a later sample never pulls the reader away from their choice.
  // A sample whose process read missed its deadline lists no main process and
  // no escaped lane, so it can say neither that the lane is absent nor that it
  // offers no Stop, and the start ends with that said instead. A Stop goes
  // through `act`, the door a keypress takes, so write mode and the
  // confirmation still stand before it.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !start) return;
    started.current = true;
    if (processesUnread(snapshot)) {
      notice(
        `The process read has not answered · cannot open ${start.scope}`,
        "warn",
      );
      return;
    }
    const lane = snapshot.lanes.find(
      (l) => l.cgroup.split("/").at(-1) === start.scope,
    );
    if (lane === undefined) {
      navigate("Agents");
      notice(`No lane runs in ${start.scope}`, "warn");
      return;
    }
    openLane(lane.id, lane.rowKey);
    if (!start.stop) return;
    const target = laneTarget(lane, c, snapshot.procs);
    if (target === null || !target.actions.includes("Stop")) {
      notice(`${laneText(lane)} in ${start.scope} offers no Stop`, "warn");
      return;
    }
    // The detail lands on the Stop row, so its command and copy hint are on
    // screen whether the confirmation opens or write mode refuses it.
    setLanding("Stop");
    act(laneIntent("Stop", target));
  });
  useKeyboard((key) => {
    const name = keyName(key);
    if (name === "ctrl+c") {
      onQuit();
      return;
    }
    if (confirming) {
      const intent = confirming;
      setConfirming(null);
      // The dialog stood open across every sample since it opened. What runs
      // is re-derived from the current one, so the reader's confirmed line is
      // the line that runs or nothing is.
      if (name === c.keys.open) {
        if (!actionAllowed(intent)) return;
        const resolved = resolveIntent(intent, snapshot, c);
        if (resolved.state !== "ready") {
          notice(`${stale[resolved.state](intent)} · nothing ran`, "warn");
          return;
        }
        void onAction(resolved.command)
          .then(() => notice(`${intent.action} ${intent.scope}: done`))
          .catch(report);
      }
      return;
    }
    if (help) {
      setHelp(false);
      return;
    }
    for (const handler of handlers) if (handler(name, key)) return;
    if (name === c.keys.quit) {
      onQuit();
      return;
    }
    for (const v of views)
      if (name === c.keys[viewKey(v)]) {
        navigate(v);
        return;
      }
    if (name === c.keys.help) setHelp(true);
    if (name === c.keys.window) setWindowIndex((i) => (i + 1) % windows.length);
    if (name === c.keys.exportJson || name === c.keys.exportMarkdown)
      // An export carries what the screen shows: the pinned sample on the
      // views that show it, the live one everywhere else.
      void onExport(
        pinnable.includes(view) ? shown : snapshot,
        name === c.keys.exportJson ? "json" : "markdown",
      )
        .then((path) => notice(`Export saved: ${path}`))
        .catch(report);
    if (name === c.keys.pin) {
      if (pinned) {
        setPinned(null);
        notice("Showing live data");
      } else {
        const past = history.at(cursor ?? snapshot.time);
        if (past) {
          setPinned(past);
          notice(
            `Agents, Resources, Builds and Storage show ${new Date(past.time).toLocaleTimeString()}`,
          );
        } else notice("No retained sample at the cursor", "warn");
      }
    }
  });
  // The marker the header draws, decided once: the fit predicate below and the
  // `Header` element at the foot of this function read the same value, so the
  // row App reserves height for is the row Header lays out.
  const headerPinnedAt = pinned && pinnable.includes(view) ? pinned.time : null;
  // The header, the blank line under it and the footer; the tabs take one
  // more row when the host, the marker and the clock leave them too little.
  const twoRowHeader = !tabsFitOneRow(
    width,
    snapshot.system.host,
    new Date(snapshot.time).toLocaleTimeString(),
    headerPinnedAt,
    c,
  );
  const contentHeight = Math.max(1, height - 3 - (twoRowHeader ? 1 : 0));
  let content: ReactNode;
  if (view === "Home")
    content = (
      <Home
        snapshot={snapshot}
        config={c}
        items={issues}
        // Recent changes use everything retained, not the Timeline window, so a
        // returning reader can find older changes. Ask only for displayed rows
        // to avoid a full-history scan.
        changes={history.recentEvents(snapshot.time, recentChanges)}
        alertsOpened={opened}
        retained={retained}
        selection={homeSelection}
        width={screenWidth(width)}
        cardWidth={detailWidth(width)}
        height={contentHeight}
        onSelect={setHomeSelection}
        onCopy={copy}
        onOpen={(row) => {
          if (row.kind === "agent") openCard("Agents", homeTarget(row));
          else if (row.kind === "change") openCard("Timeline", homeTarget(row));
          else openCard(row.item.view, row.item.target);
        }}
        // A tile drills down into a screen, the same as a card does, so it
        // goes through the same door: opening one on a pinned sample would
        // show the pinned data beside a Home that is live.
        onOpenView={(to) => openCard(to, undefined)}
      />
    );
  else if (view === "Agents")
    content = (
      <Agents
        snapshot={shown}
        history={history}
        config={c}
        opened={agentDetail}
        live={!pinned}
        windowMs={windowMs}
        width={width}
        height={contentHeight}
        onSave={onSave}
        onError={report}
        onOpen={(lane) => {
          setLanding(null);
          selectAgent(lane);
        }}
        onCopy={copy}
        onAct={act}
        onCapture={pinned ? undefined : onCapture}
        onSwitch={pinned ? undefined : onSwitch}
        onTerminal={pinned ? undefined : onTerminal}
        onEngineDetail={pinned ? undefined : onEngineDetail}
        onEngineJump={pinned ? undefined : onEngineJump}
        onOpenFiles={pinned ? undefined : onOpenFiles}
        landing={landing ?? undefined}
      />
    );
  else if (view === "Resources")
    content = (
      <Resources
        snapshot={shown}
        config={c}
        height={contentHeight}
        width={width}
        target={
          target?.kind === "group" || target?.kind === "service" ? target : null
        }
        onTargetUsed={clearTarget}
        onNotice={notice}
      />
    );
  else if (view === "Builds")
    content = (
      <Builds
        snapshot={shown}
        config={c}
        height={contentHeight}
        width={screenWidth(width)}
      />
    );
  else if (view === "Storage")
    content = (
      <Storage
        snapshot={shown}
        config={c}
        width={screenWidth(width)}
        target={target?.kind === "path" ? target.path : null}
        onTargetUsed={clearTarget}
        onNotice={notice}
        onCopy={copy}
      />
    );
  else if (view === "Timeline")
    content = (
      <Timeline
        snapshot={snapshot}
        config={c}
        retained={retained}
        windowIndex={windowIndex}
        cursor={cursor}
        width={width}
        height={contentHeight}
        onCursor={setCursor}
        onWindow={setWindowIndex}
        target={target?.kind === "time" ? target : null}
        onTargetUsed={clearTarget}
      />
    );
  else
    content = (
      <Settings
        snapshot={snapshot}
        config={c}
        settingsPath={settingsPath}
        width={screenWidth(width)}
        onSave={onSave}
        onNotice={notice}
        onCopy={copy}
      />
    );
  /**
   * Which hint set the footer draws. A process exits and the agent a reader
   * had open leaves the sample: what stays on screen is a sentence saying so,
   * and it takes only Back. The reader is not moved to another agent's data,
   * and the footer names no key that screen will not act on, which is the
   * whole of what a hint set promises.
   */
  const hintView: keyof typeof hints =
    view !== "Agents" || agentDetail === null
      ? view
      : agentDetail.lane
        ? "Agent"
        : "AgentGone";
  const lead = verdictItem(issues);
  const unread = new Set(snapshot.errors.map((e) => e.source)).size;
  const status = lead
    ? count(concernCount(issues), "concern")
    : (history.retentionWarning ??
      (unread
        ? `${unread} ${unread === 1 ? "source" : "sources"} unreadable`
        : "all clear"));
  return (
    <KeyProvider handlers={handlers}>
      <box
        flexDirection="column"
        width="100%"
        height="100%"
        backgroundColor={ui.bg}
      >
        <Header
          host={snapshot.system.host}
          pinnedAt={headerPinnedAt}
          time={snapshot.time}
          view={view}
          width={width}
          config={c}
          onNavigate={navigate}
        />
        <box height={1} flexShrink={0} />
        <box
          flexDirection="column"
          flexGrow={1}
          minHeight={0}
          minWidth={0}
          overflow="hidden"
        >
          {content}
        </box>
        <Footer
          hints={[...hints[hintView](c), [c.keys.help, "keys"]]}
          status={status}
          statusColor={status === "all clear" ? ui.ok : ui.fg}
          statusDim={!lead && status !== "all clear"}
        />
        {toast && <Toast text={toast.text} level={toast.level} />}
        {confirming && <Confirm command={confirming} config={c} />}
        {help && <Help config={c} />}
      </box>
    </KeyProvider>
  );
}
