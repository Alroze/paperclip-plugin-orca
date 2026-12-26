# paperclip-plugin-orca

Wakes the assignee of a Paperclip task when an Orca coding worker finishes, needs attention or closes. It replaces the shell `orca-watch` / `orca-bridge` pair: no systemd timer, no JSON file, no API token.

## What it does

An agent hands work to an Orca worker, registers a watch, and ends its run. Once a minute the plugin runs `orca agent list --json` once, checks every active watch, and when a worker is no longer `working` (or has gone missing) for 2 consecutive checks it:

1. posts a board comment on the task (`**Orca worker finished**`, `needs attention`, `closed or not found`, or `watch expired`) with the worker, session, Orca state, last message and the `verify` text the agent registered, then
2. calls `issues.requestWakeup` on the task, because plugin-authored comments never wake anyone. The wake-up uses the idempotency key `orca-watch:<watchId>:<outcome>`, so a retry cannot wake twice.

Rules (same as the shell bridge):

- Session watch: not `working` for 2 checks in a row means finished (`done`) or needs attention (anything else); missing from the list for 2 checks means closed.
- Worktree watch: looks at workers in that worktree updated after the watch was registered. All not working for 2 checks fires. No worker at all keeps waiting until the watch expires.
- A watch expires after 24 hours with a "watch expired" comment and a wake-up.
- A task that is done or cancelled (or gone) closes its watch quietly.
- If the Orca CLI fails, watches are kept and retried next tick. After `cliFailureAlertAfter` failures in a row the plugin logs an error and reports `error` health.

## Agent tools

| Tool | Parameters | Notes |
| --- | --- | --- |
| `orca_watch_add` | `task` (ALR-123 or issue UUID), `session` or `worktree` (exactly one), `verify` | Only the task's current assignee. Accepted even when Orca does not list the target yet (the result says so). Registering the same target again refreshes the watch. |
| `orca_watch_list` | `task?` | Active watches in your company, with age and last seen Orca state. |
| `orca_watch_remove` | `watchId` | Only the registering agent or the task's current assignee. |

How an agent uses it: start the worker, call `orca_watch_add` with the session id (or the worktree), set the 4-hour backstop monitor, and end the run. The assignee is woken with the comment when the worker finishes. To send the worker more work, register again.

## Settings (instance settings)

| Setting | Default |
| --- | --- |
| `orcaCliPath` | `/home/paperclip/.local/bin/orca-ide` |
| `orcaHome` | `/home/paperclip` (the CLI runs with `HOME` and `XDG_CONFIG_HOME=<home>/.config`, since plugin workers get a reduced environment) |
| `finishedAfterChecks` | 2 |
| `expiryHours` | 24 |
| `cliFailureAlertAfter` | 5 |

## Capabilities

`agent.tools.register`, `jobs.schedule`, `issues.read`, `issue.comments.create`, `issues.wakeup`, `database.namespace.read|write|migrate`.

## Storage

One table, `watch`, in the plugin's database namespace (`migrations/001_init.sql`). The job and the tools share it; closing a watch is a conditional `UPDATE ... WHERE status='active'`, so two ticks cannot both fire the same watch. Statuses: `active`, `finished`, `expired`, `removed`.

## Develop

```
npm install --ignore-scripts
npm --prefix node_modules/@embedded-postgres/linux-x64 run postinstall   # test Postgres
npm run typecheck && npm test && npm run build && npm run pack:check
```

Install the built folder with the Paperclip plugin installer (not done by this repo). Migrating from the shell bridge: re-register live watches with `orca_watch_add`, then stop `orca-bridge.timer`.

There is no UI; watches are visible through `orca_watch_list`.
