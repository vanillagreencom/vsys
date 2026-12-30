# Changelog

Notable changes, per [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Entries are written when a change lands, not batched at release. Write each one at 200 characters or fewer: the outcome for a person using vsys, a migration note inline on a **Breaking:** change, and credit (`— thanks @name`) when the change came from an outside contributor.

## [Unreleased]

## [0.11.0] - 2026-12-30

### Added

- Home warns when a system service averages at least 25% of one CPU core over an hour. Set the threshold with `serviceCpuPercent`. The summary reports a null level while the average is unavailable.
- Home and `vsys --once` show the warden's counts of stale test worlds, failed units and old test processes. Home shows the reading's age and flags missing or unreadable counts.
- `vsys --lane SCOPE` opens the lane in Agents. Add `--stop` to open its Stop confirmation. With write mode off, vsys shows the action so you can copy the command.
- The optional warden keeps a private record of system and slice pressure while the dashboard is closed, so you can look up what was under pressure during a slowdown.
- Agents shows Herdr addresses alongside tmux panes and distinguishes identical addresses on different cores. Open an agent's detail to see its terminal screen or jump to it.

### Changed

- The warden's `status.json` adds an `items` list in schema 1.3. Each item gives a level, title, detail and vsys arguments. The warden marks automatic cleanup as `info`.
- System services show their CPU average so far and its span while the hour average fills.
- **Breaking:** `vsys --once --summary` adds `title`, `processes` and `open` to warnings. Scripts checking `schema` must accept `vsys.summary.v2`. Existing fields keep their names and meaning.
- The drive and scrub reporter installers now start each error with one fixed `key=value` line naming what failed, such as `checksum=vsys-smart-report mismatch`, and explain it on the lines after.
- The vsys installer now opens each refusal it reports with one fixed `key=value` line naming what failed, such as `checksum=vsys-v1.2.0-linux-x86_64.tar.gz mismatch`, then explains it.
- At 150 columns or more, Resources, Storage and Timeline show details beside the list. Storage wraps cleared error dates. Resources fits the Tasks column on narrower screens.
- Resources labels readings and shows CPU use per core. Agents puts enabled Agent, PID and State columns first. Narrow rows reserve room for status, and Page Up and Page Down reach resource fields.

### Fixed

- Lane actions refuse a reused process ID and a confirmation after Agent actions is turned off. Resources and Builds keep the selected lane when a preceding row leaves.
- Agent launches preserve dollar signs in prompts. The warden keeps scratch folders when a worker's environment is unreadable and resets the orphan grace period for a replacement scope.
- Warden memory notices show the scope's soft cap. Text status shows unknown counters as unknown after failed state reads or recovery.
- When `/proc` may hide processes, vsys reports build counts, make tokens, lane age and escaped agent counts as unknown. This includes root on a host with `hidepid` enabled.
- Storage counts a scratch directory's Btrfs subvolumes and mounts in its size, where it showed a populated directory as 0 bytes.
- Stop appears only for scopes your own user manager runs. Freeze and Thaw remain available for scopes managed by another user or inside a container.
- A lane shows memory limits inherited from slices above the configured root. If vsys cannot read those limits, it shows an unknown limit and keeps any open memory cap alert.
- Enabling persistence or switching databases preserves existing history. Dashboards sharing a database show each other's samples and lane starts on Timeline.
- Pause kernel log searches after a timeout so a large journal does not delay every storage sample.
- A process that exits mid-sample on an agent lane no longer turns that lane's memory, age, state and compiler counts unknown or blanks its Builds row.
- A wall-clock step, such as timesyncd correcting the clock after resume, no longer makes one sample show CPU and disk rates several times what the machine can do, or near zero.
- Home and `--once --summary` report memory as `ok` when vsys confirms the desktop slice is absent. A failed cgroup read can still leave the meter amber.
- A missed reading keeps scratch, memory cap and pressure alerts open. A single failed scan no longer resets the pressure timer or triggers a repeat notification.
- A lane, cause or alert named from a unit with a non-ASCII character, such as `systemd-run --unit=café`, now shows that character instead of garbled Latin-1 text like `cafÃ©`.
- Settings rejects impossible key names such as `pgdown`. It saves `enter` and `esc` as `return` and `escape` and accepts function keys through `f35` and keypad keys such as `kpenter`.
- Home no longer counts agents as a fact when the process read misses its deadline or reads only part of `/proc`; the count reads as not available instead of a zero or an undercount.
- Open files lists files in the agent's own temporary directory. Agent detail reads open files only while that section is open.
- Resources warns when a group's stall or memory reading fails. Builds marks missing process counts as unknown. Storage counts filesystems once across mounts.
- Agent detail marks make jobs and the jobserver as unavailable when the lane's environment is unreadable. Replay keeps values saved in earlier recordings.
- The footer keeps the machine's standing whole, after a gap, at 80 to 95 columns; the key hints beside it are cut instead.
- Settings shows an interval of a minute or more in full (90 s reads `1m 30s`, not `1m`), and an empty Watched Btrfs mounts list reads as every Btrfs mount, not none.
- The warden scans processes once per cleanup pass and checks again before removing a folder. This cuts CPU use with many stale folders and protects a folder a worker starts using mid-pass.
- Enter on a busy service card opens that service in Resources. Copy gets the command to read its last hour of logs. Resources shows the CPU average so far or flags an unreadable service.
- Open files reads descriptors on the process thread so the dashboard stays responsive. The section shows progress and explains failed reads.
- Stop reporting kernel-withheld process details as unreadable sources. Settings and the footer now report the same distinct unreadable sources, with the singular for one source.
- Agent process trees keep whole process IDs at every depth and show program names instead of renamed main threads or file paths from command arguments.
- Test stand-in agents in temporary folders no longer raise unconfirmed-agent alerts or add lane start and stop rows to the Timeline. Alert details leave a blank line above the key hints.
- Sorting the Agents table by State groups lanes by the word the State column shows: Error, then Warning, then the lifecycle state.
- Timeline skips test scopes launched through scripts, sleep or tmux. It still records a real lane's stop when the agent exits before the scope's other processes.
- Keep memory steady when the dashboard runs for hours from source.
- Temporary test tools no longer raise an unconfirmed agent name warning inside a real agent's lane.
- Storage keeps readable scratch totals and lists unreadable paths by session. A partial total keeps an existing quota warning open until vsys can confirm recovery.
- Outside the agent's tmux server, Go to terminal uses `xdg-terminal-exec` or copies an attach command if it is missing. A stopped or replaced server disables the jump and pane read.
- A lane near its memory threshold is named by the lane on the Home card instead of by its scope's process id, and `vsys --once --summary` lists the lane's main process.
- Memory warnings exclude reclaimable file cache. The warden warns at 75% of each lane's `memory.high`. vsys credits the warden and omits its warnings from desktop notices and `--summary`.
- The memory warning title is one short sentence without a group count or lane names. Home lists the groups below it, and `--once --summary` lists each lane's main process.
- vsys-git names its source address literally, so unattended updates can pin it.
- Switching Herdr details loads the new agent's screen and jump when fresh terminal proof arrives within the new deadline, even if a timed-out sample publishes first.
- Agents shows each Herdr terminal once when agents share a scope. Home opens the selected Herdr agent's terminal when that agent leads the scope and each agent has its own terminal.
- Home opens the named agent's Herdr terminal even when a tmux launcher leads the scope. For a shared Herdr terminal, Home and Agents pick an agent that can show its screen.
- Home and the Agents flyout identify waiting workers by item or folder. Home shows the longest waits first, counts the rest and names escaped agents and busy services.
- New vsys binaries include Bun 1.4.5, which fixes a security flaw in Brotli decompression.
- A Timeline alert now stays open while the reading it was judged on cannot be taken, instead of closing and reopening as a new alert when the reading returns.
- The AUR publish script no longer reads the maintainer's `~/.ssh/config`, so a `Host` block there cannot change how the push reaches the AUR.
- Keep recorded history and newer filesystem error readings when two vsys processes save at the same time.
- Copilot lanes show their own account even below a shell. Agents explains missing accounts for confirmed agents and keeps account names for unconfirmed ones.
- The damaged-files card's next step now says "each of these filesystems" rather than "that filesystem" when the card names more than one.
- Install util-linux with both packages so filesystem error readings can use flock to save safely.
- Free-space warnings name every filesystem below the configured floor. Alerts stay open when a free-space read or the mount-list read fails. Each timeline alert records its filesystem's own readings.
- The Arch packages now require `systemd` and list `udisks2`, `tmux`, `libnotify`, `sccache`, `btrfs-progs` and `smartmontools` as optional dependencies.
- The vsys and vsys-git packages now install the Btrfs scrub reporter, so a scrub an enabled `btrfs-scrub@` timer runs leaves the report Storage reads.
- Both Arch packages install the drive reporter. Storage and Settings offer to enable its timer. udisks2 supplies readings until a report arrives. The reporter requires smartctl.
- Agent process readings appear under their correct headings.
- An agent scope recreated between or during samples shows unknown CPU and I/O rates until a baseline from the new scope is available.
- Refuse release installation when util-linux flock is missing, so filesystem error times can survive a restart.
- The scrub report no longer lists a file from another filesystem as possibly damaged when its inode and subvolume IDs match.
- An interrupted scrub no longer reads clean. Its Storage row now shows a problem and the `scrub` alert fires.
- A filesystem whose last finished scrub found damage no longer reads healthy once a later scrub stops early or its report goes missing.
- A scrub that finished right as a settings save rebuilt the collector is no longer lost; damage it found can no longer read as healthy.
- A filesystem whose scrub report is missing or stopped early no longer reads as never checked when a finished check is remembered; it reads sound or stale from that check's own age instead.
- The new-errors card names the age of the last full check that finished, even after a later scrub on that filesystem stops early, instead of saying no full check has ever run.
- When only a remembered scrub confirms damage, the card says the report is unavailable instead of claiming the damage sits in free space.
- A restored older scrub report no longer overrides a newer remembered finished check's age or damage with its own, older, clean outcome.
- Storage now tells apart a scrub check that has not finished from one that finished but was superseded by a newer remembered check, instead of saying both never finished.
- A finished scrub report with no readable start time now still reports its own damage, instead of a clean remembered check masking it.
- Where the package installed the scrub reporter, Settings and Storage offer to enable the `btrfs-scrub@` timers a watched filesystem lacks instead of the `curl | sudo bash` install.
- A Settings save made while vsys is running no longer reverts a value the reader hand-edited into `config.toml`, or drops the file's comments, when that save changes an unrelated setting.
- A live Settings save now refuses, rather than writes, a config.toml that would silently move or lose content it never meant to change, closing a rare case around a hand-written triple-quoted string.
- A live Settings save now refuses, naming the key, to edit a setting whose config.toml value spans more than one line, rather than guess where it ends and risk losing a comment or value beside it.
- A live Settings save now reads a quoted key or an indented `[keys]` table in a hand-edited `config.toml` correctly, and refuses rather than silently writes a config the loader would reject.
- Keep lane starts, lane stops and process moves in shared history after another dashboard saves a sample or vsys restarts.
- Settings no longer says Storage has no drive lifetime writes when udisks2 already supplies them with no drive reporter installed.
- Timeline keeps process names, PIDs and times for cleared unconfirmed-agent warnings across restarts. Long lists show how many processes were omitted. Page Up and Page Down scroll the detail.
- Storage's udisks2 failure message no longer names a specific cause, such as the system bus or a refusal, that vsys did not confirm.
- Incomplete process reads leave lane totals and build counts unknown in live views and replay. Nested lanes count each process once. Replay preserves recorded cgroup readings and limits.
- An empty held udisks reading, from a failed first read or two listing failures in a row, no longer stands in for "no drives" until the next sample finds a real one.
- A drive reporting no Serial, no WWN and no TimeDetected now shows unknown rather than risk a departed drive's stale reading; one with a TimeDetected is told apart by it like any other drive.
- A down or unresponsive system bus during udisks' 10-minute hold now has its swap-check listing asked once per sample, not twice, and reported as that sample's own outcome.
- The damaged-files card now says how many filesystems it excluded from the block-repair total because their counts were unreadable.
- The damaged-files card preserves mount names containing sequences such as `$&` and `$$` in its next step.
- A mixed damaged-files card's next step now names the specific mount each clause addresses, instead of a generic "that filesystem"/"these filesystems".
- The damaged-files card now says when no filesystem's block count could be read, and its next step checks an unread filesystem before pointing to a backup for one with a report.
- The damaged-files card no longer reads a readable filesystem's own damage count as unknown just because another aggregated filesystem's report is unavailable.
- A drive udisks newly sees, or one that newly reports a serial, WWN or TimeDetected, shows its lifetime writes in the sample it appears, not up to ten minutes later.
- Stop is no longer offered for a scope nested inside a container, whose bare name could stop the user manager and end the session; Freeze and Thaw still are.
- Storage clears "New errors since last check" when a finished scrub accounts for all the counter growth and leaves no damage, even if vsys read the counter before the scrub ended.
- A group-less agent lane no longer draws the root group's memory cap as its own; it reads the cap, and the danger badge, of the group actually covering it, or unknown outside the configured root.
- An agent exec'd from its scope's own shell no longer keeps that shell's account, name, pane, title or jobserver value for its whole life; the dashboard reads the agent's own values after the exec.
- A watched scope with no readable member now reads unknown CPU and swap instead of 0.
- Storage's scratch rows and markdown export, live and persisted, no longer show a false "0s ago" for a scratch root vsys could not read.
- A cgroup that has done no block I/O yet now shows Read and Written as zero bytes rather than not available, and its first write gets a rate.
- The dashboard no longer exits with "Snapshot times must increase" when the system clock steps backward. It keeps running, and history records nothing until the clock passes the newest stored sample.
- A filesystem whose scrub corrected every checksum error it found while vsys was not running no longer reads "New errors since last check" when vsys next starts.
- For a lane with no readable member, agent views and exports leave age and memory unknown. Agent detail marks the PID as unavailable, and Timeline shows "up not available" on the stop row.
- Two dashboards sharing a history database no longer end one with `database is locked` when sample writes overlap; a write waits up to 50 ms. Moving history into it from settings still can.
- An exported snapshot no longer gives a lane with no readable process a main PID of 0: the JSON carries `null` and the Markdown report writes `?`.
- On a first sample with neither CPU share read, the CPU wait tile says once that the in-use share is not available, and fits the Resources tile at 100 columns unless a capability reason is added.
- A healthy Storage integrity row now lists, under it, the days of logged checksum failures a later check cleared and that check's day, the year included where they cross one.
- A service with a small memory cap no longer draws red on Resources, and every red or amber row says why, with the numbers, in the row or its detail.
- Storage keeps confirmed damage and new errors through failed scrub reads. It shows unknown health when report ownership or order is unclear. Saved drive readings require matching serial numbers.
- Build history counts compile and link work like the live meter. Failed process reads leave the history count unknown.
- Scrub and drive reports remain readable by dashboard users when root uses a restrictive umask, including reports copied from the old scrub directory.
- A stalled `notify-send` no longer freezes the dashboard. vsys stops it after five seconds and reports the timeout and any alerts skipped while it was running.
- After two seconds, a blocked process read leaves counts unknown. vsys keeps drawing samples, measuring known scratch paths and preserving alerts and lane history until the read finishes.
- The compiled binary ships the production build of React, so the dashboard draws a retained day of history faster and uses less CPU.
- Home and Timeline update charts with arriving and expired samples instead of scanning the whole history. Charts start at the next column boundary, up to one column into the window.
- Storage warns only when the Btrfs filesystem itself is read-only. A read-only mount such as `/sysroot` on Fedora Atomic no longer triggers a danger card.
- Timeline stop rows keep the lane name, account and PID from the last sample holding a process when its scope remains empty before disappearing.
- The warden applies the agent slice’s resource limits to eligible builds started directly in Herdr terminals.
- Agents shows the verified terminal title for unnamed Herdr terminals when the running agent provides one.
- The unconfirmed-tool card now recommends an `executables` entry, not a paths fragment, for a process that matched a configured tool by its own executable name rather than by a script.
- A drive swapped in under a reused kernel name, even into or out of one reporting no serial or WWN, no longer shows the previous drive's stale reading for the rest of udisks' 10-minute hold.
- A udisks SMART query that stalls past its deadline is now always reported as a timeout, instead of sometimes showing as an unexplained empty result.
- The drive reporter now bounds each drive's smartctl query with a timeout, so a stalled drive or a wedged USB bridge costs only that drive's report instead of blocking every report after it.
- Settings' drive lifetime reports row now names udisks2, not the report directory, as the source once udisks2 supplies the number with no report to read.
- Storage's damage count and file list no longer say no check has reported, or claim a report is confirmed gone, when a finished check is remembered but the current report is unavailable.
- The new-errors card's next step now says "each of these filesystems" when it names more than one, instead of pointing at only the first one as "that filesystem".
- The warden now removes a gone lane's scratch folder that holds a read-only directory. A folder it still cannot remove is logged once, not at every sweep.
- The warden refuses process moves when it cannot read agents.slice and reports its memory as unreadable.

## [0.10.0] - 2026-10-02

### Added

- Add the optional agent warden component with launcher scripts, user-unit templates, documentation, and CI checks. Refuse warden CI when the warden unit test file is missing.
- Storage says whether a filesystem's data is damaged, lists the files at the start of each damaged block, and says when the disk was last checked. An unchecked one never reads healthy.
- The mouse wheel moves the selection on Storage and on the Timeline change list, one row per notch. On Storage it first scrolls through a detail taller than the screen.
- Read checksum failures from the kernel log, so Storage dates the last new error and names the inode with no reporter, and say which source gave each time and which were read.
- Ship a Btrfs scrub reporter that lists the files at each damaged block's start or marks the block unnamed, with a one-command installer offered until the default report directory appears.
- Storage measures the temporary directories running agents name, except one another user owns such as `/tmp`, and a selected scratch root says where it came from.
- An agent-tools overlay entry with a shipped CLI's name adds where this machine installed it, and `vsys --once` names a process whose agent name was not confirmed.
- Ship a drive reporter, a root timer that leaves one smartctl report per drive where vsys reads lifetime writes, with a one-command installer.
- Show drive lifetime writes from udisks2 without root where no drive reporter is installed, and name the source of each total.
- Add `vsys warden install`, `vsys warden uninstall` and `vsys warden status` for marked user units, copied warden data and safer status checks.
- Ship warden files and shared data in archives, AUR packages and the curl installer. AUR keeps Bun bundles, and installer keeps shared file modes.
- `vsys --once --summary` prints a cheap verdict JSON for flyouts and skips scratch collection.
- Settings names the file an edit here will save to, beside the history database and error-memory rows.

### Changed

- An open concern card writes its detail as paragraphs, one per idea, with a blank row before `Next` and `Copy`.
- An open concern card writes as much as the screen has room for, measured from what is drawn around it, instead of a fixed six rows. Its key line no longer falls off the bottom.
- Recording a sample no longer recompresses the samples before it, so the dashboard stays responsive as history builds up. Memory holds slightly fewer samples before retention shortens.
- The dashboard reads processes on a thread of its own. Process collection uses a quarter to a third less processor time, and a keystroke no longer waits while `/proc` is read.
- Scratch measurement runs on a thread of its own and holds no more than the share of a processor core the new Scratch scan share setting allows. Readings arrive a little less often.
- **Breaking:** `vsys --once` reports `sccache.state` in place of `sccache.available`. Read `true` as `"read"`; `false` is now `"absent"` or `"failed"`.
- Settings follow `XDG_CONFIG_HOME` and history `XDG_STATE_HOME`. Existing files in `~/.config/vsys/` and `~/.local/state/vsys/` stay in use until you move them. `agent-tools.json` stays put.
- Dashboard defaults add cursor-agent and antigravity and drop dsh/agy. Warden defaults drop dsh/agy/omp/ori/fx/muse. Keep any in ~/.config/vsys/agent-tools.json, or config.toml agentTools.
- The warden now moves a mise or listed-executable agent under a desktop folder, and no longer moves an overlay tool listed by `paths` alone; add `executables` to such an entry.
- Agent Warden no longer duplicates a consumer's desktop notices, repeats near-limit or headroom warnings only after the condition clears, and reads status without rewriting its state file.

### Fixed

- What a reader opens is drawn at one indent everywhere, right of the row's own text, so an expansion on Home, Storage, Settings or an agent reads as a child of its row.
- Narrowing `Pane variables` to your own name no longer stops vsys recognising the pane it draws in, which had left the Terminal section unable to tell for a pane vsys was drawing in.
- The Terminal section no longer captures the pane vsys draws in when `VSYS_PANE` holds a zero-padded pane id, a pane id in the pane position, or a tmux selector such as `+` or `{last}`.
- The Terminal section no longer captures the pane vsys draws in when `VSYS_PANE` spells it any other way tmux takes, such as `vsys:build.1` or `vsys:2`, and says so when it cannot tell.
- Storage no longer says no scratch directory is configured while the first measurement is still running, or above rows for directories it has just measured.
- A failed scratch scan keeps the last complete sizes and their measurement time and names the failure beside them, rather than reporting what it had counted so far.
- A filesystem's last scrub check survives a reboot instead of reading as never checked again; the installer carries an existing check over on upgrade.
- The scrub reporter installer's missing-unit refusal, and the README, now name Fedora's and Ubuntu's btrfs-progs packages as not shipping `btrfs-scrub@.service`.
- The scrub reporter installer now carries legacy reports into the directory the installed release's own config names, not a separate hardcoded one that could differ for an older release.
- The scrub reporter installer no longer leaves a half-copied legacy report behind if interrupted, and its success message always names the real persisted directory.
- The scrub reporter installer no longer aborts silently, with no error shown, on a coreutils build where a skipped-destination rename reports failure.
- The scrub reporter installer no longer risks deleting or overwriting a report the reporter is actively writing while it carries old reports over from the previous tmpfs directory.
- The scrub reporter installer no longer claims a report survives a reboot when the release it installed still writes reports to a tmpfs directory.
- Settings saves no longer pin the default agent list in `config.toml`. They keep overlay-only tools, a newer overlay edit and a hand-written list that removes shipped names.
- The Terminal section no longer captures the pane vsys draws in, which showed the detail page inside itself, and its `Go to terminal` row no longer offers a move to the pane the reader is in.
- The card for agents outside the agent slice writes one sentence per group of processes that started alike, counts what it cannot fit, and stops at six rows so its next step stays on screen.
- A failed sccache query stays an unreadable source on every sample, and the Builds cache tile says the query failed rather than that sccache is not running.
- Timeline no longer reports a confinement change when a process that was not an agent moves cgroups, and lane start and stop lines no longer claim a watched scope or that the lane's processes left.
- Timeline records a Btrfs device error seen for one sample, and keeps host CPU pressure one alert while the busiest lane changes.
- Per-group disk writes no longer read as available when the session does not hand the io controller to its groups; Settings names that as the cause.
- Closing the terminal vsys draws in, dropping its SSH session or killing its tmux pane now ends vsys the way the quit key does, instead of leaving it sampling with nothing attached.
- The Agents trend column fills in one read for all rows on screen, stops rereading whole windows as time passes, and shows its trends at once when you return to the screen.
- Lane charts no longer skip rows a destination database already held before history was merged into it.
- A Settings change no longer stalls the dashboard by rereading the whole retained history when the history database itself did not change.
- Clicking a Home, Settings or agent detail row opens it as Enter does, and stacked mounts can each be selected.
- Storage and agent detail keep the selected row when rows change above it, and two quick arrow presses move two rows.
- A fast flick of the mouse wheel over a list moves the selection one row per notch, not one row in all.
- A list entry vsys looks up and does not find is now handled as missing at the lookup, rather than left to fail at a later read; the type check refuses code that reads one without a guard.
- Cards naming lanes with CJK characters or control bytes stay inside their rows, wide characters keep table columns aligned, and the verdict keeps `agents.slice` whole.
- Desktop apps whose binary carries an agent's name no longer appear as escaped agent lanes, and a bundled agent engine stays an agent after an update replaces it.
- Agents on a machine with no agent slice defined or running no longer raise a danger card that never clears; Settings says they are not compared against a shared limit.
- Missing default scratch directories no longer show as sources vsys cannot read, even under a path that is a file. A list that differs from the default still reports its missing directories.
- A script or program that only shares an agent CLI's name, such as `bash pi.sh`, no longer appears as an agent lane.
- An agent installed under a desktop prefix such as `/opt` counts as an agent when an agent-tools install location names it.
- vsys no longer stops sampling when a udisks drive query fails to start; that drive's lifetime writes stay unknown instead.
- A stalled udisks SMART query over D-Bus no longer freezes vsys; the read is abandoned after a bounded wait and storage reports it as unreadable.
- An open card on a terminal narrower than 28 columns wraps its text and command instead of dropping what passes the edge.
- Quitting while a scratch scan is stuck on a stalled mount now exits at once instead of waiting for a second Ctrl-C.
- Timeline keeps host memory pressure one alert while the swap holder changes, instead of closing and reopening it or missing it when two scopes trade the top spot.
- Settings' editor and a row a capture pushes down now stay in view across the layout change under the terminal's own frame timing, instead of sometimes landing at the top of the list.
- The desktop-swap card no longer offers an `agents.slice` command or next step on a machine with no agent slice; it names the agent lanes holding the swap instead.
- Settings no longer reports agent-slice io delegation as available when an unreadable ancestor, or a second agent slice, actually withholds it.
- Settings' per-group io-delegation note now names Storage too when the slice withholding io sits above the configured agent slice, since that also blanks the slice's own Storage total.
- Per-group disk writes no longer read as available when any real instance of the agent slice withholds the io controller; Settings names that slice as the cause.
- Settings no longer claims Storage's slice total is blank when the withholding directory sits below the slice's own occurrence, including a same-named nested instance.
- Settings: the settings-file row's help text now describes only where an edit saves, not where vsys read the running configuration from.
- Settings now shows the settings file path the next save will actually use, even after the reader moves it mid-session or saves before the next sample.
- The unconfirmed-tool card no longer tells the reader to cover a path it could not read; it points at checking the process directly instead.
- A process is no longer dropped from the sample entirely when vsys cannot read the script of a configured agent name with no install location.
- A process whose configured agent name sits outside every install location vsys knows now raises a Home card naming it, instead of staying visible only in the `--once` snapshot.
- The unconfirmed-tool card now names the exact path it checked, so its advice no longer points a scripted agent at the wrong directory.
- The unconfirmed-tool card now names every process it carries and every distinct path, instead of collapsing a fifth process or a shared tool name into one path.
- The scrub reporter now checks every 4 KiB sector of a damaged 64 KiB block, not just its start, and still flags an unresolved block even with no diagnostic text.
- Storage marks a damaged address unresolved, not dropped, when a name holds a line-separator character, and never lists a partial name set for an unresolved address.
- The new-errors card says no full check has ever run on a filesystem that was never checked, instead of claiming one ran longer ago than some unstated time.
- The scrub reporter installer now installs from a tagged release and checks its SHA256SUMS, refusing an unverified or mismatched download.
- The drive reporter installer now installs from a tagged release and checks its SHA256SUMS, refusing an unverified or mismatched download.
- The drive reporter installer's checksum-mismatch refusal now names both the downloaded file's digest and the release's expected one.
- The optional warden now removes a finished agent's scratch folder on a desktop that runs programs hiding their environment, such as ssh-agent or op, instead of keeping every folder forever.
- vsys no longer hangs on every future sample when journalctl stalls or tmux's server wedges; both now give up after a bounded wait.
- vsys now force-kills a kernel log or tmux read that ignores its shutdown signal, instead of leaving every future sample waiting on it forever.
- vsys no longer reports udisks2 as absent when it refuses a drive query with permission denied or operation not permitted; the drive's lifetime writes stay unknown instead.

### Security

- The drive reporter systemd service now runs with NoNewPrivileges, ProtectSystem=full, ProtectHome and PrivateTmp, keeping only the /dev access it needs.

## [0.9.0] - 2026-09-11

### Added

- Arch Linux users can install `vsys` from the AUR, or `vsys-git` to track the main branch.
- Install vsys without a clone: one `curl … | bash` line from the README puts a verified standalone binary in `~/.local/bin`. A download that fails its checksum is not installed.

### Changed

- **Breaking:** the program is now `vsys`. Move `~/.config/vsys-view/` to `~/.config/vsys/`, move `~/.local/state/vsys-view/` to `~/.local/state/vsys/`, and repoint `sqlitePath` in your config.
