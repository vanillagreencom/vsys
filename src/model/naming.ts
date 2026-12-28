import { basename } from "node:path";
import type { CollectionConfig } from "../collect/settings";
import { serverPart } from "../collect/tmux";
import type { Lane, Proc } from "./types";

/** comm may name a runtime's main thread instead of argv[0]'s program. */
export function programName(proc: Proc): string {
  const command = proc.command[0];
  return command
    ? basename(command.replace(/ .*$/, ""))
        .replace(/:.*$/, "")
        .replace(/^-/, "")
    : proc.comm;
}

/**
 * The first of the named variables that carries a value. An unreadable
 * environment is not an unset variable, so it stays unknown.
 */
export function firstEnv(
  proc: Proc | undefined,
  names: string[],
): string | null {
  if (!proc || proc.envAvailable === false) return null;
  for (const name of names) {
    const value = proc.env[name];
    if (value) return value;
  }
  return null;
}
/** A scope root can be the agent's launcher rather than the agent itself. */
export function accountSource(
  main: Proc | undefined,
  members: Proc[],
): { agent: Proc; environment: Proc | undefined } | undefined {
  const agent =
    (main?.tool ? main : members.find((p) => p.tool)) ??
    members.find((p) => p.unconfirmedTool);
  return agent
    ? { agent, environment: agent.envAvailable === true ? agent : main }
    : undefined;
}
/**
 * Two agents in one worktree differ by their account, so the configuration
 * directory basename names the lane. A process that names no configuration
 * directory has no account vsys can read, and a constant word in its place
 * would widen every lane name without telling the lanes apart.
 */
export function accountName(
  main: Proc | undefined,
  c: CollectionConfig,
  tool: string,
): string | null {
  if (!tool) return null;
  const prefix = `${tool.toUpperCase()}_`;
  const others = c.agentTools
    .filter((name) => name !== tool)
    .map((name) => `${name.toUpperCase()}_`);
  const own = c.accountEnv.filter((name) => name.startsWith(prefix));
  // A launcher can inherit another tool's account. Only neutral names may
  // supply the fallback when this tool exports no account directory.
  const rest = c.accountEnv.filter(
    (name) =>
      !name.startsWith(prefix) &&
      !others.some((other) => name.startsWith(other)),
  );
  const dir = firstEnv(main, [...own, ...rest]);
  return dir ? basename(dir) : null;
}
/**
 * tmux exports the pane address into every pane. A shell that knows the
 * window title exports it under the configured name; neither is required.
 */
export function paneName(main: Proc | undefined, c: CollectionConfig): string {
  return firstEnv(main, c.paneEnv) ?? "";
}
/**
 * The tmux server the pane belongs to, from the `TMUX` its own shell carries:
 * the socket path and the server's own pid, which every client of that server
 * carries alike. Empty when the process exported none, which is not a claim
 * about which server it is.
 */
export function paneSocket(main: Proc | undefined): string {
  return serverPart(firstEnv(main, ["TMUX"]));
}
export function windowTitle(
  main: Proc | undefined,
  c: CollectionConfig,
): string {
  return firstEnv(main, c.titleEnv) ?? "";
}
/**
 * Make writes the job count and the token pool into the configured variable.
 * Both stay unknown, not unset, when the environment was not read.
 */
export function jobserver(
  main: Proc | undefined,
  envNames: string[],
): {
  jobs: number | null;
  jobserver: string | null;
  jobsKnown: boolean;
} {
  const flags = firstEnv(main, envNames) ?? "";
  const jobs = flags.match(/(?:^|\s)-j\s*(\d+)/)?.[1];
  const auth = flags.match(/--jobserver-(?:auth|fds)=(\S+)/)?.[1];
  return {
    jobs: jobs === undefined ? null : Number(jobs),
    jobserver: auth ?? null,
    jobsKnown: main !== undefined && main.envAvailable !== false,
  };
}
/**
 * Config chooses which parts name a lane and in which order. Parts with no
 * value are left out, so a lane never carries an empty separator.
 */
export function laneName(
  parts: Record<string, string | null>,
  order: string[],
): string {
  return order
    .map((part) => parts[part])
    .filter((value): value is string => Boolean(value))
    .join(" ");
}
/**
 * Names that repeat name nothing: three rows reading `ghostty` tell the reader
 * nothing about which is which. Each colliding set takes the first candidate
 * that separates every one of its members, so a name only grows a suffix when
 * it needs one, and a candidate already inside the name is not repeated. The
 * caller's last candidate has to be unique, which is what ends the search.
 */
export function distinctNames<T>(
  items: T[],
  name: (item: T) => string,
  candidates: ((item: T) => string)[],
): string[] {
  const named = items.map((item) => ({ item, name: name(item) }));
  const groups = new Map<string, typeof named>();
  for (const entry of named) {
    const group = groups.get(entry.name);
    if (group) group.push(entry);
    else groups.set(entry.name, [entry]);
  }
  for (const [shared, group] of groups) {
    if (group.length < 2) continue;
    const separates = candidates.find((pick) => {
      const values = group.map((entry) => pick(entry.item));
      return (
        values.every((value) => value) &&
        new Set(values).size === group.length &&
        values.every((value) => !shared.includes(value))
      );
    });
    if (!separates) throw new Error(`Names cannot be separated: ${shared}`);
    for (const entry of group)
      entry.name = `${shared} ${separates(entry.item)}`;
  }
  return named.map((entry) => entry.name);
}
const utf8 = new TextDecoder("utf-8");
/**
 * systemd escapes a byte it cannot carry in a unit name as `\xNN`. Only the
 * escapes are decoded here: the caller has already split the name on systemd's
 * own separator, so a decoded hyphen cannot be mistaken for one. systemd
 * escapes each byte of a UTF-8 character on its own, so a run of escapes is
 * decoded as one UTF-8 byte sequence.
 */
function unescapeUnit(field: string): string {
  return field.replace(/(?:\\x[0-9a-fA-F]{2})+/g, (run) => {
    const bytes = new Uint8Array(run.length / 4);
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Number.parseInt(run.slice(i * 4 + 2, i * 4 + 4), 16);
    return utf8.decode(bytes);
  });
}
/** The suffix systemd adds to keep a generated unit name unique. */
const generated = (field: string): boolean =>
  /^\d+$/.test(field) || /^[0-9a-f]{6,}$/.test(field);
/**
 * A unit name as a reader reads it. systemd builds a scope name from the
 * launcher, the program and a value that makes the name unique, joined with
 * hyphens, with every hyphen inside a field escaped. None of that machinery is
 * a name:
 *
 * - `app-Hyprland-chromium\x2dpersonal-af7ff2b7.scope` is the documented
 *   desktop form `app-LAUNCHER-NAME-UNIQUE`, so the launcher goes and the one
 *   escaped hyphen separates the program from its profile: `chromium (personal)`.
 * - `agent-confine-854045-20986.scope` follows no convention, so the outer
 *   field stays as context and the inner one names it: `agent 854045`.
 * - `tmux.service` carries no machinery and is already a name.
 *
 * A name whose fields were not generated keeps every field, because nothing
 * marks which of them the reader can spare.
 */
export function unitLabel(name: string): string {
  const bare = name.replace(/\.(scope|service|slice|mount|socket|target)$/, "");
  const fields = bare.split("-");
  const desktop = fields[0] === "app";
  if (desktop) fields.shift();
  const suffix = fields.length > 1 ? fields.at(-1) : undefined;
  const trimmed = suffix !== undefined && generated(suffix);
  if (trimmed) fields.pop();
  const outer = fields[0];
  const inner = fields.at(-1);
  if (outer === undefined || inner === undefined) return bare;
  // The desktop form names the launcher before the program; anything else has
  // no such contract, so its outer field is kept as the context it gives.
  const kept = desktop
    ? [inner]
    : trimmed && fields.length > 2
      ? [outer, inner]
      : fields;
  const words = kept.map(unescapeUnit);
  const [only, ...others] = words;
  if (
    only !== undefined &&
    others.length === 0 &&
    only.split("-").length === 2
  ) {
    const [program, instance] = only.split("-");
    return `${program} (${instance})`;
  }
  return words.join(" ");
}
/**
 * A lane named in text: its name, then the process leading it. A table carries
 * the id in a column of its own, but a sentence has none, so two lanes with one
 * name would read as one. A lane that leads no process is its name alone.
 */
export function laneText(lane: { name: string; mainPid: number }): string {
  return lane.mainPid ? `${lane.name} PID ${lane.mainPid}` : lane.name;
}

/** A launcher can lead a scope while its only agent works on another item. */
export function workerName(
  worker: Lane | Proc,
  byPid: ReadonlyMap<number, Proc>,
) {
  let source = worker;
  if ("pids" in worker) {
    const agents = worker.pids
      .map((pid) => byPid.get(pid))
      .filter((proc) => proc?.tool);
    const [agent] = agents;
    if (agents.length === 1 && agent) source = agent;
  }
  const mainPid = "pid" in source ? source.pid : source.mainPid;
  const folder = basename(source.cwd ?? "");
  const item = /\b[a-z][a-z0-9]*-\d+\b/i;
  const id = source.branch?.match(item)?.[0] ?? folder.match(item)?.[0];
  if (id) return { name: id.toUpperCase(), place: "on", mainPid };
  if (folder) return { name: folder, place: "in", mainPid };
  return { name: mainPid ? String(mainPid) : "", place: "", mainPid };
}
