# paperclip-plugin-orca

Runs agents' Orca workers end to end (create worktrees, launch, read, send, close, clean up) and wakes the assignee of a Paperclip task when an Orca coding worker finishes, needs attention or closes. It replaces the shell `orca-watch` / `orca-bridge` pair: no systemd timer, no JSON file, no API token.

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

## Worker tools (0.2.0)

All company-scoped; the caller must be the task's current assignee unless noted. The Orca CLI is the only thing the plugin talks to; every call is fakeable in tests.

| Tool | Parameters | What it does |
| --- | --- | --- |
| `orca_worktree_create` | `task`, `repo`, `name`, `base?` | `worktree create --repo name:<repo> --name <name> --no-parent [--base-branch]`; records the worktree for the task; reuses an open one of the same name. |
| `orca_worker_launch` | `task`, `worktree`, `agent`, `model`, `brief`, `data` (`code`/`sensitive`), `verify` | Checks the data rule, model allowlist and lane cap, then `agent launch --surface terminal --environment local --worktree path:<p>`, registers a worktree watch, and posts one "Orca worker launched" comment on the task. Returns the terminal handle, watch id and the session id once the worker has reported (usually within seconds). |
| `orca_worker_read` | `session` | Latest result (`agent read`, falling back to `agent show` for OpenCode), bounded to 6000 characters; marks the worker collected. Any agent in the company, for sessions the plugin launched or watched. |
| `orca_worker_send` | `session`, `message`, `verify` | Follow-up work for a finished worker (`orchestration send --type dispatch` to its terminal handle; `agent send` for chats), re-registers its watch. Refused while it is working. |
| `orca_worker_close` | `session` | `terminal close --terminal <handle> --tab`. Refused while it is working. The worktree stays. |
| `orca_workers_list` | `task?` | Open workers and tracked worktrees with their Orca state. Any agent in the company. |
| `orca_worktree_remove` | `worktree` | `worktree rm` (no force, keeps the branch) when the safety checks below pass. |

`orca_watch_add` also tracks the worker it watches, so cleanup covers watched sessions as well as launched ones.

### Data rule and lanes

`data: "sensitive"` (statements, personal data, PII, secrets) is refused for any model matching `sensitiveDeniedModels` (default `omniroute/nvidia-free`, `omniroute/at-developer`, `omniroute/at-developer-light`) and for any model not matching `sensitiveAllowedModels` (default `claude-*`, `codex-*`, `gpt-*`, `omniroute/strata-qwen4`). The deny list wins. `modelRules` is the allowlist per agent kind and carries the lane caps (default: nvidia-free 3, at-developer-light 2, strata-qwen4 1, company-wide; Claude and Codex uncapped). Only launched workers that are still working (or have not reported yet and are under 10 minutes old) count. Briefs for denied-list models get the standard "Don't open statement files, fixtures or personal data" line appended.

### Automatic cleanup (in the minute job)

- **Sessions:** a tracked worker is closed once it is `done`, its watch fired with outcome finished, no new watch or send exists for it, and either it was collected with `orca_worker_read` or `closeAfterHours` passed since the watch fired. Working, waiting and blocked sessions are never closed. Chats cannot be closed from the CLI and are only forgotten. Routine closes post nothing; they are logged.
- **Worktrees:** removed (`worktree rm`, no force, branch kept) only when it is a plugin-created or tracked worktree with at least one tracked worker, all those workers are closed, nothing in it is working or waiting, no watch on it is active, `git status` is clean including untracked files, and its HEAD is contained in the repo's main branch (local or `origin/`). The main checkout, a detached HEAD and the main branch itself are never removed. Any git failure skips and retries after 10 minutes. One short comment is posted on the task per removal. At most 3 removals per tick.
- Claims (`closing_at`, `removing_at`) make each step happen once even if two ticks overlap; a claim older than 10 minutes counts as abandoned.

## Settings (instance settings)

| Setting | Default |
| --- | --- |
| `orcaCliPath` | `/home/paperclip/.local/bin/orca-ide` |
| `orcaHome` | `/home/paperclip` (the CLI runs with `HOME` and `XDG_CONFIG_HOME=<home>/.config`, since plugin workers get a reduced environment) |
| `finishedAfterChecks` | 2 |
| `expiryHours` | 24 |
| `cliFailureAlertAfter` | 5 |
| `modelRules` | `[{agent, model, maxConcurrent?}]`: claude opus-5-6 / sonnet-5-6 / haiku-5-5, codex-smart, opencode nvidia-free (3), at-developer-light (2), strata-qwen4 (1) |
| `sensitiveAllowedModels` | `claude-*`, `codex-*`, `gpt-*`, `omniroute/strata-qwen4` |
| `sensitiveDeniedModels` | `omniroute/nvidia-free`, `omniroute/at-developer`, `omniroute/at-developer-light` |
| `autoCloseSessions` | true |
| `closeAfterHours` | 2 |
| `autoRemoveMergedWorktrees` | true |
| `mainBranches` | `{}`; repos not listed try `main`, then `master` |

## Capabilities

`agent.tools.register`, `jobs.schedule`, `issues.read`, `issue.comments.create`, `issues.wakeup`, `database.namespace.read|write|migrate`.

## Storage

Tables `watch` (migration 001), `worker` and `worktree` (migration 002) in the plugin's database namespace. The job and the tools share it; closing a watch is a conditional `UPDATE ... WHERE status='active'`, so two ticks cannot both fire the same watch. Statuses: `active`, `finished`, `expired`, `removed`.

## Develop

```
npm install --ignore-scripts
npm --prefix node_modules/@embedded-postgres/linux-x64 run postinstall   # test Postgres
npm run typecheck && npm test && npm run build && npm run pack:check
```

Install the built folder with the Paperclip plugin installer (not done by this repo). Migrating from the shell bridge: re-register live watches with `orca_watch_add`, then stop `orca-bridge.timer`.

There is no UI; watches are visible through `orca_watch_list`.
