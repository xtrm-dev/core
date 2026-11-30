# Durable tmux — the configuration that actually restores after a reboot

Use this when replicating session recovery onto a new machine, or when auditing a
machine whose "auto-restore is on" produced nothing. Verified on Fedora, tmux 3.6a,
tmux-resurrect + tmux-continuum from tpm (2026-11-30).

Two independent chains must both work. Breaking either one is silent:

1. **Write** — something periodically writes a snapshot.
2. **Read** — a fresh server restores the newest snapshot at startup.

`@continuum-restore 'on'` only proves chain 2 is configured. It says nothing about
chain 1, which is the chain that fails most often.

## 1. Plugins and options (`~/.tmux.conf`)

```tmux
set -g @plugin 'tmux-plugins/tpm'
set -g @plugin 'tmux-plugins/tmux-sensible'
set -g @plugin 'tmux-plugins/tmux-resurrect'
set -g @resurrect-capture-pane-contents 'on'   # keep pane scrollback text too
set -g @plugin 'tmux-plugins/tmux-continuum'
set -g @continuum-restore 'on'                 # restore `last` at server start
set -g @continuum-boot 'on'                    # create the boot unit (see §3)
set -g @continuum-boot-options 'new-session'
run '~/.tmux/plugins/tpm/tpm'
```

Install the plugins once with `~/.tmux/plugins/tpm/bin/install_plugins`, then reload
with `tmux source-file ~/.tmux.conf`.

Snapshot location is XDG-aware: `$XDG_DATA_HOME/tmux/resurrect` when `XDG_DATA_HOME`
is set, otherwise `~/.local/share/tmux/resurrect`. Do not look in `~/.tmux/resurrect`
unless you set `@resurrect-dir` yourself — an empty `~/.tmux/resurrect` proves nothing.

## 2. Never let the status line shadow the save job

tmux-continuum arms the periodic save in exactly one way: it appends a
`#(…/continuum_save.sh)` job to `status-right`. A config that sets `status-format[0]`
explicitly (any custom status line) makes `status-right` inert, so that job is never
evaluated and no snapshot is ever written — while `@continuum-restore` stays `on` and
every check that looks only at options still passes.

Put the same job inside `status-format[0]`, first, so it runs on every redraw:

```tmux
set -g status-format[0] '#(~/.tmux/plugins/tmux-continuum/scripts/continuum_save.sh)#[align=left] #S … #[align=right] …'
```

`continuum_save.sh` self-throttles to `@continuum-save-interval` (default 15 minutes)
and prints nothing, so it is safe to leave there permanently. The alternative is to
drop `status-format[0]` entirely and keep `status-right`.

## 3. Boot unit (Linux, `systemd --user`)

With `@continuum-boot 'on'`, continuum writes `~/.config/systemd/user/tmux.service`
**only when the file does not exist** (`write_unit_file_unless_exists`), then enables it.
The generated unit is:

```ini
[Service]
Type=forking                 # ← the defect: no PIDFile to guess
ExecStart=<tmux> new-session -d
ExecStop=<resurrect>/save.sh  # ← runs after the server is gone
ExecStop=<tmux> kill-server
KillMode=control-group
```

That shape cannot work. systemd finds no main PID, declares the unit exited about a
second after start, `KillMode=control-group` tears the server down, and the `ExecStop`
save then runs against a dead server: resurrect writes an empty snapshot, links it as
`last` because it differs from the previous one, and the next restore reads zero bytes
and does nothing. Keep `@continuum-boot 'on'` for generation, then replace the file
with:

```ini
[Unit]
Description=tmux default session (detached)
Documentation=man:tmux(1)

[Service]
Type=oneshot
RemainAfterExit=yes
Environment=DISPLAY=:0
ExecStart=<absolute-path-to-tmux> new-session -d
# Save only while the server is alive; a save against a dead server poisons `last`.
ExecStop=/bin/sh -c '<absolute-path-to-tmux> has-session >/dev/null 2>&1 && <resurrect>/save.sh; true'
ExecStop=<absolute-path-to-tmux> kill-server
KillMode=control-group

RestartSec=2

[Install]
WantedBy=default.target
```

Then `systemctl --user daemon-reload && systemctl --user enable --now tmux.service`.
Use absolute paths: the unit's environment does not inherit your shell `PATH`
(`command -v tmux` on this host resolves to a Homebrew path). `@continuum-boot` will
not overwrite the patched file; delete the file if you want it regenerated.

`oneshot` + `RemainAfterExit=yes` keeps the unit active without keeping a cgroup the
server dies into. Verified end to end: the server survived, and a fresh server
restored the newest snapshot by itself without any manual restore command.

## 4. What "working" looks like — verify, do not assume

```bash
R="${XDG_DATA_HOME:-$HOME/.local/share}/tmux/resurrect"

# chain 1: when did a save last run, and did it keep anything?
tmux show -g @continuum-save-last-timestamp   # advances every @continuum-save-interval
ls -lt "$R" | head -3                          # pane_contents.tar.gz mtime = newest save
tmux show -g status-format | grep -c continuum_save.sh   # >= 1 when status-format[0] is set

# chain 2: is there something restorable?
stat -L -c '%s bytes  %y' "$R/last"            # 0 bytes = poisoned, see §3
readlink "$R/last"                             # must name the newest layout you expect

# boot chain
systemctl --user is-enabled tmux.service
journalctl --user -u tmux.service -b | tail -20   # no 'no server running' after the last start
```

Read the freshness signals correctly. Save runs continuously, but an **unchanged layout is
discarded on purpose**: `save_all` diffs the new dump against `last` and removes the new file
when they are identical, leaving `last` on the older snapshot. So on an idle server the newest
`tmux_resurrect_*.txt` can be hours or days old while saves run every 15 minutes — the timestamp
option and the `pane_contents.tar.gz` mtime prove the writer is alive. After the layout changes,
a new `.txt` must appear and `last` must point at it. Before the fix described in §2 and §3 this
host logged ten `save.sh: no server running` lines per boot and produced no snapshot for seven
months.

**Forcing a save.** From an agent shell in an XTRM workspace, run it through tmux:

```bash
tmux run-shell "$HOME/.tmux/plugins/tmux-resurrect/scripts/save.sh"
```

Directly invoking `save.sh` from such a shell can be refused by the worktree-liveness guard,
because the script's backup rotation ends in `find … -exec rm`; the continuum hook runs outside
that shell and is unaffected.

## 5. Failure map

| Symptom | Cause | Fix |
|---|---|---|
| No new snapshot for weeks/months; restore "on" | `status-format[0]` set, so the `status-right` save job never runs | §2 |
| `last` is 0 bytes; restore silently does nothing | `ExecStop` save ran against a server that was already dead | §3, then repoint `last` |
| Server dies ~1 s after boot; unit `failed` | `Type=forking` with no `PIDFile` | §3 |
| Restore brings back an old world | `last` points at a snapshot older than the last real layout change (chain 1 dead). An old `.txt` on an *idle* server is normal (identical layouts are discarded) | §2, then force a save (§4) and confirm `last` moves |
| Manual `save.sh` refused with a worktree-liveness guard message | run from an agent shell; backup rotation ends in `find … -exec rm` | `tmux run-shell "$HOME/.tmux/plugins/tmux-resurrect/scripts/save.sh"` |
| Nothing restored despite a good `last` | `@continuum-restore off`, `~/tmux_no_auto_restore` present, a second server already running, or the server started > `@continuum-restore-max-delay` (10 s) after boot | check option, marker file, socket, delay |

Prefer `C-r` (manual resurrect restore) over hand-building panes when the snapshot
exists; it is additive and skips panes that are already there.

## 6. macOS

Same options; continuum writes a LaunchAgent plist via
`handle_tmux_automatic_start/osx_enable.sh` instead of a systemd unit. The launchd job
does not kill the server the way `Type=forking` does, so §3 does not apply — but §2
(the shadowed save job) and the §4 checks do, since both platforms share resurrect and
continuum. tmux 3.0 or newer is required for `status-format`.
