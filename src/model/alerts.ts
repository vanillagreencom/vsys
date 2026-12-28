import { spawnText } from "../collect/io";
import type { CollectionConfig } from "../collect/settings";
import type { Config } from "../config/config";
import { laneText } from "./naming";
import type { Alert, Rule, Snapshot } from "./types";
import {
  consumerName,
  cpuJudgment,
  escapedAgent,
  memoryHighJudgment,
  processesUnread,
  scratchJudgments,
} from "./verdict";

/** Rules emit transitions, with sustained pressure measured in wall time. */
export class AlertEngine {
  private active = new Set<string>();
  private pressureSince = new Map<string, number>();
  evaluate(s: Snapshot, c: CollectionConfig): Alert[] {
    const next = new Set<string>();
    const pressureKeys = new Set<string>();
    const alerts: Alert[] = [];
    const hit = (
      rule: Rule,
      subject: string,
      condition: boolean,
      message: string,
      repeat = false,
      source?: Alert["source"],
    ) => {
      if (!condition) return;
      // The source is part of the alert's identity, so vsys's own judgment
      // taking over from a warden that stopped opens a new alert to notify.
      const key = `${rule}:${subject}${source ? `:${source}` : ""}`;
      next.add(key);
      if (repeat || !this.active.has(key))
        alerts.push({
          time: s.time,
          rule,
          subject,
          message,
          ...(source ? { source } : {}),
        });
    };
    for (const p of s.procs) {
      hit(
        "unconfined",
        `${p.pid}:${p.start}:${p.tool}`,
        escapedAgent(p, s, c),
        `${p.tool} PID ${p.pid} runs outside ${c.agentSlice}`,
      );
    }
    // An unread reading keeps an open alert open, as memory-high does below.
    const keep = (key: string, unread: boolean) => {
      if (unread && this.active.has(key)) next.add(key);
    };
    for (const l of s.lanes) {
      keep(`memory-cap:${l.id}`, !l.memoryMaxKnown);
      hit(
        "memory-cap",
        l.id,
        l.dangerous,
        `${laneText(l)} has a memory cap below ${c.memoryFloor} bytes`,
      );
    }
    const cpu = cpuJudgment(s, c.pressureAmber);
    for (const g of s.groups) {
      const { judged } = memoryHighJudgment(g, s);
      keep(`memory-high:${g.path}`, judged === "unjudged");
      keep(`memory-high:${g.path}:warden`, judged === "unjudged");
      hit(
        "memory-high",
        g.path,
        judged === "fired" || judged === "warden",
        judged === "warden"
          ? `The agent warden warns ${consumerName(g, s)} is near its memory limit`
          : `${g.name} is near memory.high`,
        false,
        judged === "warden" ? "warden" : undefined,
      );
      for (const [kind, p] of Object.entries(g.pressure)) {
        const key = `${g.path}/${kind}`;
        const host = kind === "cpu" ? cpu : "fired";
        if (p === null || host === "unjudged") {
          keep(`pressure:${key}`, true);
          if (this.pressureSince.has(key)) pressureKeys.add(key);
        } else if (host === "fired" && p.some > c.pressureAmber) {
          pressureKeys.add(key);
          const since = this.pressureSince.get(key) ?? s.time;
          this.pressureSince.set(key, since);
          hit(
            "pressure",
            key,
            s.time - since >= c.pressureHoldSeconds * 1000,
            `${g.name} ${kind} pressure is ${p.some}%`,
          );
        }
      }
    }
    for (const v of s.storage.volumes) {
      hit("btrfs-ro", v.mount, v.readOnly, `${v.mount} is read-only`);
      for (const [kind, delta] of Object.entries(v.delta))
        hit(
          "btrfs-errors",
          `${v.fsid}/${kind}`,
          delta > 0,
          `${v.device} ${kind} grew by ${delta}`,
          true,
        );
    }
    for (const scrub of s.storage.scrubs)
      hit("scrub", scrub.path, scrub.problem, `Scrub problem: ${scrub.path}`);
    for (const { subject: scratch, judged } of scratchJudgments(
      s.storage.scratch,
      c.scratchQuota,
    )) {
      keep(`scratch:${scratch.path}`, judged === "unjudged");
      hit(
        "scratch",
        scratch.path,
        judged === "fired",
        `${scratch.path} exceeds ${c.scratchQuota} bytes`,
      );
    }
    // A sample that read no process cannot say an escaped agent was confined
    // or a process-named lane ended, so neither notification clears.
    if (processesUnread(s)) {
      const lanes = new Set(s.lanes.map((l) => `memory-cap:${l.id}`));
      for (const key of this.active)
        if (
          key.startsWith("unconfined:") ||
          (key.startsWith("memory-cap:") && !lanes.has(key))
        )
          next.add(key);
    }
    for (const key of this.pressureSince.keys())
      if (!pressureKeys.has(key)) this.pressureSince.delete(key);
    this.active = next;
    return alerts.filter(
      (a, i) =>
        alerts.findIndex(
          (b) => b.rule === a.rule && b.subject === a.subject,
        ) === i,
    );
  }
}

/** How long one notify-send call may run before it is killed as a failure. */
export const notifyTimeoutMs = 5000;

/**
 * The alerts whose rule the reader chose to receive as desktop notifications.
 * A warning the warden raised is left out: the warden's own handoff delivers
 * its desktop notice, so sending it here too would show it twice.
 */
export function notifiable(alerts: Alert[], c: Config): Alert[] {
  return alerts.filter(
    (a) => a.source !== "warden" && c.notifications.includes(a.rule),
  );
}

/**
 * Sends each alert it is given; `notifiable()` chooses them. Notification
 * argv never passes through a shell.
 */
export async function notify(
  alerts: Alert[],
  timeoutMs = notifyTimeoutMs,
): Promise<void> {
  const failures: Error[] = [];
  for (const a of alerts) {
    const { error, status, timedOut } = await spawnText(
      ["notify-send", "--app-name=vsys", "--", `vsys: ${a.rule}`, a.message],
      timeoutMs,
    );
    if (timedOut)
      failures.push(new Error(`notify-send timed out after ${timeoutMs} ms`));
    else if (status !== 0)
      failures.push(new Error(`notify-send exited ${status}: ${error.trim()}`));
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      `${failures.length} notification(s) failed: ${failures
        .map((e) => e.message)
        .join("; ")}`,
    );
}
