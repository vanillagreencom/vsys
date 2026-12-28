import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config/config";
import { defaults } from "../config/config";
import type {
  Capability,
  CapabilityId,
  Group,
  Lane,
  Proc,
  Service,
  Snapshot,
  Volume,
} from "../model/types";

/**
 * Claude Code as its native installer lays it out: a launcher link on PATH,
 * resolving to the version it runs. A process the fixture starts through the
 * link runs that version, so it is an agent by where it is installed.
 */
export const claudeLink = "/home/reader/.local/bin/claude";
const claudeBinary = "/home/reader/.local/share/claude/versions/2.1.0";
/** The kernel cgroup of the user manager of the user running the tests. */
const uid = process.getuid?.() ?? 1000;
export const userManager = `/user.slice/user-${uid}.slice/user@${uid}.service`;

/**
 * One of the warden's shipped `status.json` fixtures, which its own suite
 * proves are what it writes, so a reader is tested on the warden's shape.
 */
export const wardenFixture = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dir, `../../warden/fixtures/${name}.json`),
      "utf8",
    ),
  );

/** Fake kernel files never require systemd, mounted test disks, or live agents. */
export function fixture() {
  const root = join(process.cwd(), "tmp", `vsys-test-${crypto.randomUUID()}`);
  mkdirSync(root, { recursive: true });
  const config = defaults();
  config.cgroupRoot = join(root, "cgroup");
  config.cgroupTop = join(root, "cgroup-root");
  config.procRoot = join(root, "proc");
  config.btrfsRoot = join(root, "btrfs");
  config.sysBlockRoot = join(root, "block");
  config.scrubDir = join(root, "scrub");
  config.smartDir = join(root, "smart");
  config.errorMemoryPath = join(root, "state/filesystem-errors.json");
  config.scratchDirs = [];
  config.sqlitePath = join(root, "history.db");
  const agentToolsPath = join(root, ".config/vsys/agent-tools.json");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  for (const path of [
    config.cgroupRoot,
    config.procRoot,
    config.btrfsRoot,
    config.sysBlockRoot,
  ])
    mkdirSync(path, { recursive: true });
  const psi =
    "some avg10=0.00 avg60=0.00 avg300=0.00 total=100\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";
  function group(name: string, pids: number[] = []) {
    const path = join(config.cgroupRoot, name);
    for (const [file, value] of Object.entries({
      "cpu.stat": "usage_usec 1000\nuser_usec 500\nsystem_usec 500",
      "cgroup.procs": pids.join("\n"),
      "cpu.weight": "100",
      "cpu.max": "max 100000",
      "memory.current": "10000",
      "memory.high": "max",
      "memory.max": "max",
      "memory.swap.current": "0",
      "memory.swap.max": "max",
      "pids.current": String(pids.length),
      "pids.max": "max",
      "io.stat": "259:0 rbytes=1000 wbytes=2000 rios=1 wios=2\n",
      "memory.stat":
        "anon 5000\nfile 4000\ninactive_file 0\nfile_dirty 0\nfile_writeback 0\n",
      "cpu.pressure": psi,
      "memory.pressure": psi,
      "io.pressure": psi,
    }))
      write(join(path, file), value);
  }
  function proc(
    pid: number,
    groupPath: string,
    options: {
      command?: string[];
      start?: number;
      ticks?: number;
      parent?: number;
      env?: string;
      cwd?: string;
      threads?: number;
      comm?: string;
      /** The executable link, `command[0]` unless given. */
      exe?: string;
    } = {},
  ) {
    const command = options.command ?? [claudeLink];
    const exe =
      options.exe ?? (command[0] === claudeLink ? claudeBinary : command[0]);
    if (exe === undefined)
      throw new Error(`fixture: proc ${pid} has an empty command and no exe`);
    const fields = Array.from({ length: 50 }, () => "0");
    fields[0] = "S";
    fields[1] = String(options.parent ?? 1);
    fields[11] = String(options.ticks ?? 10);
    fields[17] = String(options.threads ?? 1);
    fields[19] = String(options.start ?? 100);
    fields[21] = "10";
    const path = join(config.procRoot, String(pid));
    write(
      join(path, "stat"),
      `${pid} (${options.comm ?? "claude"}) ${fields.join(" ")}`,
    );
    write(join(path, "cmdline"), `${command.join("\0")}\0`);
    write(join(path, "cgroup"), `0::${userManager}/${groupPath}\n`);
    write(join(path, "status"), "Name:\tclaude\nVmSwap:\t2 kB\n");
    write(join(path, "environ"), options.env ?? "");
    for (const [name, value] of Object.entries({
      cwd: options.cwd ?? root,
      exe,
    })) {
      const pathLink = join(path, name);
      rmSync(pathLink, { force: true });
      symlinkSync(value, pathLink);
    }
  }
  write(join(config.procRoot, "loadavg"), "0.1 0.2 0.3 1/100 10");
  write(join(config.procRoot, "uptime"), "1000.0 900.0");
  write(
    join(config.procRoot, "meminfo"),
    "MemTotal: 1000 kB\nMemAvailable: 600 kB\nSwapTotal: 200 kB\nSwapFree: 100 kB\n",
  );
  write(
    join(config.procRoot, "self/mountinfo"),
    `1 0 0:1 / / rw - ext4 /dev/root rw\n2 1 0:2 ${userManager} ${config.cgroupRoot} rw - cgroup2 cgroup rw\n`,
  );
  for (const kind of ["cpu", "memory", "io"])
    write(join(config.procRoot, "pressure", kind), psi);
  group(".");
  group("agents.slice");
  group("app.slice");
  return {
    root,
    config,
    agentToolsPath,
    write,
    group,
    proc,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
/**
 * A PATH directory holding a getconf stand-in with this fixture's clock
 * and page units, disabled systemd timers, and the real flock for error-memory
 * saves. A program run with it as its whole PATH reaches no tmux server and
 * no build cache.
 */
export function hermeticBin(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const getconf = join(bin, "getconf");
  writeFileSync(
    getconf,
    '#!/bin/sh\ncase "$1" in\n  CLK_TCK) echo 100 ;;\n  PAGESIZE) echo 4096 ;;\n  *) exit 1 ;;\nesac\n',
  );
  chmodSync(getconf, 0o755);
  const flock = Bun.which("flock");
  if (flock === null) throw new Error("hermeticBin: flock is not installed");
  symlinkSync(flock, join(bin, "flock"));
  const systemctl = join(bin, "systemctl");
  writeFileSync(
    systemctl,
    '#!/bin/sh\ncase "$1" in\n  is-enabled)\n    shift\n    if [ "$1" = "--" ]; then shift; fi\n    for unit do echo disabled; done\n    exit 1 ;;\n  *) exit 1 ;;\nesac\n',
  );
  chmodSync(systemctl, 0o755);
  return bin;
}
/**
 * Runs `body` as a module in a child whose whole environment is `HOME=home`
 * and `VSYS_TEST_INPUT`, the JSON of `input`, with `module` imported as
 * `subject`, and returns the JSON the body prints. Bun reads the home
 * directory once per process, so a path under a planted home resolves only in
 * a child.
 */
export async function underHome(
  home: string,
  module: string,
  body: string,
  input: unknown,
): Promise<unknown> {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import * as subject from ${JSON.stringify(module)};\n${body}`,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { HOME: home, VSYS_TEST_INPUT: JSON.stringify(input) },
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`underHome: exit=${code}\n${stderr}`);
  return JSON.parse(stdout);
}
/** Tests assume a complete host unless they remove a capability themselves. */
export function capabilitySnapshot(): Capability[] {
  return (
    [
      "cgroup2",
      "delegation",
      "psi",
      "io-stat",
      "scrub",
      "smart",
      "agent-slice",
    ] as CapabilityId[]
  ).map((id) => ({
    id,
    available: true,
    failure: null,
    source: `/fixture/${id}`,
    detail: "",
  }));
}
export function emptySnapshot(time = 1000): Snapshot {
  return {
    capabilities: capabilitySnapshot(),
    time,
    durationMs: 0,
    system: {
      host: "fixture",
      cores: 8,
      load: [0, 0, 0],
      uptime: 100,
      memory: { MemTotal: 1000, MemAvailable: 500 },
      pressure: { cpu: { some: 0, full: 0, total: 0 } },
      zram: [],
    },
    groups: [],
    procs: [],
    processRead: "complete",
    storage: { volumes: [], scratch: [], sessions: [], scrubs: [] },
    lanes: [],
    alerts: [],
    errors: [],
    services: [],
  };
}
export function serviceSnapshot(overrides: Partial<Service> = {}): Service {
  return {
    path: "system.slice/loop.service",
    name: "loop.service",
    identity: "1:2",
    read: true,
    cpuHourPercent: null,
    cpuSoFarPercent: null,
    cpuSoFarMs: null,
    ...overrides,
  };
}
export function groupSnapshot(overrides: Partial<Group> = {}): Group {
  return {
    path: "agents.slice/a.scope",
    identity: null,
    parent: "agents.slice",
    name: "a.scope",
    pids: [],
    cpuUsec: 0,
    cpuPercent: 0,
    weight: 100,
    cpuMax: "max 100000",
    memory: 0,
    high: null,
    highRead: true,
    max: null,
    maxRead: true,
    swap: 0,
    swapMax: null,
    swapMaxRead: true,
    tasks: 0,
    tasksMax: null,
    tasksMaxRead: true,
    cache: null,
    fileStat: { inactiveFile: 0, fileDirty: 0, fileWriteback: 0 },
    ioRead: null,
    ioWrite: null,
    readRate: null,
    writeRate: null,
    pressure: {},
    ...overrides,
  };
}
export function laneSnapshot(overrides: Partial<Lane> = {}): Lane {
  return {
    id: "agents.slice/a.scope",
    name: "lane-a",
    account: "default",
    pane: "",
    address: "",
    window: "",
    elsewhere: false,
    server: "unknown",
    self: "no",
    title: "",
    cwd: "/repo",
    branch: "main",
    tool: "claude",
    cgroup: "agents.slice/a.scope",
    mainPid: 40,
    pids: [40],
    cpu: 5,
    cpuShare: 0,
    pressure: 0,
    memoryPressure: 0,
    ioPressure: 0,
    rss: 1024,
    cache: 0,
    swap: 0,
    readRate: 0,
    writeRate: 0,
    tasks: 1,
    rustc: 0,
    cargo: 0,
    tests: 0,
    builds: {},
    linkers: 0,
    sccache: 0,
    memoryMax: null,
    memoryMaxKnown: true,
    cpuWeight: 100,
    jobs: null,
    jobserver: null,
    jobsKnown: true,
    age: 10,
    state: "sleeping",
    blocked: 0,
    blockedOn: null,
    unconfined: false,
    dangerous: false,
    ...overrides,
  };
}
export function processSnapshot(overrides: Partial<Proc> = {}): Proc {
  return {
    pid: 40,
    ppid: 1,
    start: 100,
    comm: "claude",
    command: ["/usr/bin/claude"],
    executable: "/usr/bin/claude",
    cwd: "/repo",
    group: "/agents.slice/a.scope",
    state: "S",
    threads: 1,
    rss: 1024,
    swap: 0,
    ticks: 10,
    cpuPercent: 0,
    age: 10,
    env: {},
    envAvailable: true,
    branch: "main",
    tool: "claude",
    build: null,
    ...overrides,
  };
}
export function volumeSnapshot(
  mount: string,
  overrides: Partial<Volume> = {},
): Volume {
  return {
    mount,
    device: "/dev/x",
    fsid: mount,
    options: [],
    readOnly: false,
    free: 1e12,
    total: 2e12,
    errors: {},
    delta: {},
    sinceStart: {},
    ...overrides,
  };
}
/** A snapshot that triggers every cause the ladder knows, one of each. */
export function everyCauseSnapshot(c: Config): Snapshot {
  const s = emptySnapshot();
  s.system.load = [s.system.cores, 0, 0];
  const g = (path: string, name: string, o: Partial<Group> = {}) =>
    groupSnapshot({ path, name, ...o });
  s.system.pressure = {
    cpu: { some: 90, full: 0, total: 0 },
    memory: { some: 80, full: 0, total: 0 },
    io: { some: 70, full: 41, total: 0 },
  };
  s.lanes = [
    laneSnapshot({ id: "lane-escaped", name: "escaped", unconfined: true }),
    laneSnapshot({ id: "lane-capped", name: "capped", dangerous: true }),
    laneSnapshot({ id: "w.scope", name: "writer", pids: [1], ioPressure: 40 }),
  ];
  s.procs = [
    processSnapshot({ pid: 1, build: "ld.mold" }),
    processSnapshot({
      pid: 2,
      comm: "pi",
      command: ["/usr/bin/pi"],
      executable: "/usr/bin/pi",
      tool: null,
      unconfirmedTool: "pi",
      unconfirmedPath: "/usr/bin/pi",
    }),
  ];
  s.groups = [
    g("w.scope", "w.scope", { writeRate: 209715200 }),
    g("app.slice", c.desktopSlice, { swap: c.swapFloor + 1 }),
    g("app.slice/gnome.scope", "gnome.scope", { swap: 992 }),
    g("agents.slice", c.agentSlice, { cache: 85899345920 }),
    g("h.scope", "h.scope", { memory: 100, high: 100 }),
  ];
  s.storage.volumes = [
    volumeSnapshot("/ro", { readOnly: true }),
    volumeSnapshot("/bad", { delta: { "x/corruption_errs": 1 } }),
    volumeSnapshot("/full", { free: 5, total: 100 }),
  ];
  // One filesystem per storage-integrity state: damage found, errors since
  // the last check, a state that could not be read, and the mounts above,
  // which carry no report at all and so read as never checked.
  const counters = { "1/corruption_errs": 1 };
  s.storage.volumes.push(
    volumeSnapshot("/damaged", { fsid: "damaged-fs" }),
    volumeSnapshot("/grown", {
      fsid: "grown-fs",
      errors: counters,
      countersAvailable: true,
      lastErrorAt: s.time - 1000,
      lastErrorSize: 26,
    }),
    volumeSnapshot("/opaque", {
      fsid: "opaque-fs",
      errors: counters,
      countersAvailable: true,
    }),
  );
  const bytes = c.scratchQuota + 1;
  s.storage.scrubs = [
    { path: "/scrub", text: "errors", problem: true },
    {
      path: "/scrub-damaged",
      text: "Error summary: csum=26",
      problem: true,
      readable: true,
      fsid: "damaged-fs",
      startedAt: s.time - 3600000,
      status: "finished",
      uncorrectable: 26,
      corrected: 0,
      addresses: [
        {
          logical: 953118621696,
          paths: [
            "/repo/target/debug/build/glib-sys/build-script-build",
            "/repo/target/debug/build/glib-sys/build_script_build-c664",
          ],
        },
        { logical: 1597612883968, paths: ["/home/reader/letter.txt"] },
      ],
    },
    {
      path: "/scrub-grown",
      text: "Error summary: no errors found",
      problem: false,
      readable: true,
      fsid: "grown-fs",
      startedAt: s.time - 3600000,
      status: "finished",
      uncorrectable: 0,
      corrected: 0,
      addresses: [],
    },
    {
      path: "/scrub-opaque",
      text: "something no parser knows",
      problem: true,
      readable: false,
      fsid: "opaque-fs",
      startedAt: null,
      status: null,
      uncorrectable: null,
      corrected: null,
      addresses: null,
    },
  ];
  s.storage.scratch = [
    { path: "/scratch", bytes, age: 0, error: null, origin: "configured" },
  ];
  s.services = [serviceSnapshot({ cpuHourPercent: c.serviceCpuPercent * 2 })];
  return s;
}
/**
 * A machine whose agents all started outside the agent slice: `lanes` lanes
 * of `perLane` processes each, spread over `scopes` scopes, all descended
 * from one ancestor that repeats itself.
 */
export function escapedSnapshot(o: {
  lanes: number;
  perLane?: number;
  scopes?: number;
  env?: Record<string, string>;
}): Snapshot {
  const per = o.perLane ?? 1;
  const scopes = o.scopes ?? 2;
  const s = emptySnapshot();
  s.lanes = Array.from({ length: o.lanes }, (_, i) =>
    laneSnapshot({
      id: `lane-${i}`,
      name: `kendex agent-${i}`,
      mainPid: 1000 + i * per,
      pids: Array.from({ length: per }, (_, n) => 1000 + i * per + n),
      unconfined: true,
    }),
  );
  const root = (pid: number, ppid: number, start: number) =>
    processSnapshot({
      pid,
      ppid,
      start,
      comm: "systemd",
      group: "/init.scope",
      tool: null,
    });
  s.procs = [
    root(1, 0, 0),
    root(2, 1, 5),
    ...s.lanes.flatMap((lane, i) =>
      lane.pids.map((pid) =>
        processSnapshot({
          pid,
          ppid: 2,
          start: 10,
          group: `/user.slice/tmux-spawn-${i % scopes}.scope`,
          env: o.env ?? { PATH: "/usr/bin" },
        }),
      ),
    ),
  ];
  return s;
}
