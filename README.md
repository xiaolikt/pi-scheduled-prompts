# pi-scheduled-prompts

**English** · [简体中文](https://github.com/xiaolikt/pi-scheduled-prompts/blob/main/docs/zh-CN.md)

Schedule prompts in Pi for a specific time, at regular intervals, or with cron. Continue the current conversation, start a fresh session, or run a background job after Pi exits.

## Install

Use Node.js 22.19 or later. Run one of the following commands, then enter `/reload` in any open Pi session.

```bash
pi install npm:pi-scheduled-prompts
```

To install from GitHub instead, run

```bash
pi install git:github.com/xiaolikt/pi-scheduled-prompts
```

For local development, clone the repository and add the absolute path to `scheduled-prompts.ts` to the `extensions` array in `~/.pi/agent/settings.json`. Keep its sibling modules in place. Enable only one copy of the extension.

## Quick start

Ask Pi to “check the build every 15 minutes” or “start a fresh session every Friday at 6 PM to draft a changelog.” You can also use slash commands directly.

```text
/sched add 15m -- Check the latest build and summarize failures.
/sched add "0 9 * * 1-5" -- Prepare a weekday briefing.
/sched spawn "0 18 * * 5" -- Draft this week's changelog.
/sched list
```

| Command | Where the prompt runs | Can the original Pi session exit? |
|---|---|---|
| `/sched add` | In the current conversation, using its context | No |
| `/sched spawn` | In a fresh Pi session, preferring a [Herdr](https://herdr.dev) tab | No |
| `/sched background` | In a separate `pi --print` process managed by a Linux systemd user service | Yes |

The extension uses `pi.sendUserMessage()` for the current session. A busy agent receives the prompt as a follow-up. Each message includes a unique run ID so that a late delivery cannot match a new task with the same text.

## Schedule formats

| Format | Example | Meaning |
|---|---|---|
| Interval | `30s`, `15m`, `2h`, `1d` | Repeat from the creation time, with a minimum interval of one second |
| Five-field cron | `10 7 * * 1-5` | Run at 07:10 on weekdays in the scheduler's local time zone |
| One-time ISO 8601 | `2030-01-02T07:10:00+08:00` | Run once at the given instant. Choose a future date and include an offset or `Z` |

Cron fields are minute, hour, day of month, month, and day of week. They accept wildcards, steps, ranges, and comma-separated lists. Sunday is 0 or 7. When both day fields are restricted without wildcards, either can match.

## Manage tasks

Use `/sched help` for the command list. Replace `<id>` with an ID from `/sched list`, such as `s1`. Background IDs start with `b`.

| Command | Effect |
|---|---|
| `/sched add <spec> -- <prompt>` | Schedule a message in this session |
| `/sched spawn <spec> -- <prompt>` | Schedule a fresh session |
| `/sched background <spec> -- <prompt>` | Schedule a Linux background job |
| `/sched list` | Show the current branch's schedules and all background jobs |
| `/sched edit <id> <spec> -- <prompt>` | Replace the schedule and prompt. Intervals restart from the edit time |
| `/sched timeout <id> <seconds>` | Set a timeout from 0 to 604800 seconds. The default of 0 disables it |
| `/sched verify <id> <JSON>` | Configure an outcome check. Use `off` to remove it |
| `/sched logs <id>` | Show the 20 most recent runs |
| `/sched run <id>` | Request one extra run without canceling the schedule |
| `/sched pause <id>` or `/sched resume <id>` | Pause or resume a task. Omit the ID or use `all` for session tasks only |
| `/sched rm <id>` | Remove a schedule and retain its run history |

Pausing or removing a task does not stop an active run. Pausing cancels a requested run that has not started yet. Pi may still deliver a follow-up it already accepted. Bulk resume skips expired or invalid tasks and reports the reasons. Completed one-time tasks remain visible with no next run.

### Tools available to the model

These tools share state with the slash commands. Tool timestamps are in UTC.

| Tool | Arguments |
|---|---|
| `scheduled_prompts_create` | `spec`, `prompt`, optional `mode` (`inject` by default, `spawn`, or `background`), `timeoutSeconds`, and `verify` |
| `scheduled_prompts_list` | None |
| `scheduled_prompts_manage` | `id` and `action` (`pause`, `resume`, `remove`, or `run`) |
| `scheduled_prompts_edit` | `id` and any of `spec`, `prompt`, `timeoutSeconds`, and `verify`. Pass `verify: {}` to clear the rule |
| `scheduled_prompts_logs` | `id` and optional `offset` for pages of 20 runs, newest first |

## Run after Pi exits

```text
/sched background 10 7 * * * -- Generate the daily report in reports/daily.json.
```

Background jobs use their creation directory and launch PATH. They need Pi credentials and any other resources available to the user service. They do not inherit conversation history. All Pi sessions using the same data directory can manage them. If a concurrent edit conflicts with yours, list the jobs again before retrying.

### Restore jobs after a reboot

Run the following from the installed package directory. For a typical npm install through Pi, look in `~/.pi/agent/npm/node_modules/pi-scheduled-prompts`.

```bash
bash install-restore.sh
systemctl --user is-enabled pi-scheduled-prompts-restore.service
journalctl --user -u pi-scheduled-prompts-restore.service
```

The installer enables a one-shot service. It may show as inactive after completing successfully. Rerun the installer if the package moves. The service restores pending background jobs when the systemd user manager starts. With lingering enabled, this can happen before login: run `loginctl enable-linger "$USER"` as that user and check `loginctl show-user "$USER" -p Linger`. The installer warns when lingering is off, because jobs are then restored only after a desktop login. Jobs that need a desktop or browser still depend on that environment.

Paused, removed, and completed jobs stay inactive. Interrupted runs are marked unknown and are not automatically repeated. After reboot the launcher uses the user service environment and adds Node and Pi locations to PATH.

## Verify an outcome

A normal assistant reply or a zero exit code does not prove that a report was generated. Choose a rule that checks the intended result. Without a rule, the extension reports the business outcome as unverified.

```text
/sched verify s1 {"file":"reports/daily.pdf"}
/sched verify s1 {"file":"result.json","jsonField":"result.status","equals":"done"}
/sched verify s1 {"file":"run.log","contains":"export complete"}
/sched verify s1 {"check":"check-export"}
/sched verify s1 off
```

Each command replaces the previous rule. Relative paths resolve from the task directory. A file must be nonempty and new or changed in content. Touching a file or writing identical bytes does not pass. Text and JSON checks accept files up to 4 MiB. For append-only logs, only new bytes count. JSON paths use dot notation and compare scalar values as strings.

For an independent check, install a trusted executable in `~/.pi/agent/scheduled-prompts/verifiers/`. Its name may contain letters, numbers, underscores, and hyphens. The program runs in that directory without arguments and receives `PI_RUN_ID` and `PI_RUN_STARTED_AT`. It must exit with code 0 within 30 seconds and keep each output stream within 64 KiB.

Interactive runs capture the baseline when the matching message starts. Changes made while a prompt waits in the queue do not count. Background jobs capture the baseline when claiming a run. A headless fallback captures it just before launch. Failed checks do not resubmit the task.

## Execution and recovery

- **Session storage.** Pi stores schedules as custom entries on the current branch. Resume the session with `/resume` to continue. A new session without a file can lose schedules if you exit before its first message. Independently created tasks on sibling branches have distinct internal IDs. Inherited tasks keep their identity.
- **Missed runs.** A saved occurrence up to two hours late runs once. Older occurrences are skipped. The scheduler skips overlaps instead of building up a queue for the same task. A skipped overlap is written to `/sched logs` as 上次执行未结束，本次跳过 together with the advanced next run, so a reload does not repeat it.
- **Concurrency.** Processes sharing the database deduplicate scheduled occurrences by session, task identity, and due time. Background jobs advance the schedule and record the run in one transaction. A crash after dispatch can leave an unknown outcome. Open sessions do not automatically synchronize edits.
- **Retries.** On SQLite lock contention the scheduler yields and retries after about 250 ms. A failed automatic session submission may retry once after 30 seconds if the next occurrence is farther away. Manual runs, model errors, nonzero exits, and uncertain launches are not automatically retried.
- **Timeouts.** Interactive runs start timing when their message begins. Aborting a turn can affect other messages in that turn. Linux headless runs receive SIGTERM as a process group, then SIGKILL after five seconds if needed. Processes that leave the group are outside this cleanup.
- **Herdr.** The receiving session needs the same extension version and data directory. A one-use file supplies the timeout before database registration. If the tab never confirms startup, the result is marked unknown after 60 seconds. When Herdr is unavailable, the extension falls back to `pi --print` and logs to `~/.pi/agent/scheduled-spawn-<sessionId>-<id>-<uid>.log`.
- **History.** SQLite stores run history and background prompts in `~/.pi/agent/scheduled-prompts/tasks.sqlite`. Background logs live in the same directory. If a result cannot be written, the extension retries every five seconds and saves it under `pending-results/` for recovery without repeating the task. If both locations are unwritable, only the in-memory copy remains.

## Development

Run `npm test` with Node.js 24 or later. The package includes JavaScript workers for npm installations and TypeScript sources for development. Planned features include per-task delivery preferences, second-level cron, recurrence rules, and optional worktree isolation for fresh sessions.

## License

MIT
