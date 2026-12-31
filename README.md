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
| `orca_worker_launch` | `task`, `worktree`, `agent?`, `model?` (leave both out: the plugin picks the first free lane that fits, 0.7.0), `brief`, `data` (`code`/`sensitive`), `verify`, `purpose?`, `reviews?` | Checks the data rule, model allowlist, a free lane (role lanes when set, else the lane cap) and the provider's daily limit for the purpose, then `agent launch --surface terminal --environment local --worktree path:<p>`, registers a worktree watch, and posts one "Orca worker launched" comment on the task. Returns the terminal handle, watch id and the session id once the worker has reported (usually within seconds). |
| `orca_worker_read` | `session` | Latest result (`agent read`, falling back to `agent show` for OpenCode), bounded to 6000 characters; marks the worker collected. Any agent in the company, for sessions the plugin launched or watched. |
| `orca_worker_send` | `session`, `message`, `verify` | Follow-up work for a finished worker (`orchestration send --type dispatch` to its terminal handle; `agent send` for chats), re-registers its watch. Refused while it is working. |
| `orca_worker_close` | `session` | `terminal close --terminal <handle> --tab`. Refused while it is working. The worktree stays. |
| `orca_workers_list` | `task?` | Open workers and tracked worktrees with their Orca state. Any agent in the company. |
| `orca_lanes` | `purpose?`, `data?`, `task?`, `reviews?` | Read only (0.6.0). Lanes per role in order, busy or free, and today's launches against each provider's daily limits. With `purpose` (and `task`/`reviews` for review, QA, security) it marks which free lanes fit, using the launch checks. Any agent in the company. |
| `orca_worktree_remove` | `worktree` | `worktree rm` (no force, keeps the branch) when the safety checks below pass. |

`orca_watch_add` also tracks the worker it watches, so cleanup covers watched sessions as well as launched ones.

### Providers, roles, caps and independence (0.3.0)

Each model has an Orca **agent kind** (`claude`, `codex`, `opencode`: how it is launched) and a **provider** (the vendor: Anthropic, OpenAI, NVIDIA, Zhipu GLM, Local Qwen; changeable per model). Roles (`implement`, `review`, `qa`, `security`, `plan`) are set per provider and can be overridden per model. `orca_worker_launch` takes `purpose` (default `implement`) and is refused unless the model has that role.

- **Data rule:** `data: "sensitive"` is refused for any model marked `sensitive: "never"` (default: `omniroute/nvidia-free`, `at-developer`, `at-developer-light`), whatever else is set. Briefs for those models get the standard "Don't open statement files, fixtures or personal data" line.
- **Lane caps:** `maxConcurrent` per model, company-wide, counting only plugin-launched workers that are still working (or not yet reported and under 10 minutes old). Defaults: nvidia-free 3, at-developer-light 2, strata-qwen4 1.
- **Independence, enforced in code:** a reviewer never shares the model or the provider of the work it judges.
  - `purpose: "review"` needs `reviews` (worker id, session or terminal handle); the reviewed worker's model and provider are the implementer.
  - `purpose: "qa"` or `"security"` judge the whole task: `reviews` is a task identifier or worker id (default: the launching task). Every plugin-tracked implementing worker on that task, and on tasks sharing the worktree, counts. If none is known the launch is allowed and the result and comment say so.
  - Review rules ("work by X is reviewed by A, then B") narrow the allowed reviewers further, most specific first (model, then provider, then any work). A rule listing a same-provider reviewer is skipped at launch; the settings page and `onValidateConfig` reject it.
  - A refusal names the implementers and lists the allowed models in preference order, so the agent can retry once with the right one.
- `plan` is for planning, architecture and investigation workers that write no change. Default holders: Opus, Sonnet, codex-smart. Plan workers are not implementers, so they never count in independence checks and are not themselves checked.
- Workers launched before 0.3.0 (no purpose) count as implementers.

### Role lanes and daily limits (0.6.0)

- **Role lanes** (setting `lanes`): each role (Development, Review, QA, Security, Plan) has its own ordered list of lanes; a lane is one worker at a time of that role and names one model (`agent:model`). The lane number is the preference order. A launch with purpose P needs a free lane of P with that model; it takes the lowest free one, and the lane is recorded on the worker and in the launch comment ("development lane 2, omniroute/nvidia-free"). A worker keeps its lane while it runs (same running rule as the lane cap). A role with no lanes takes no launches. While `lanes` is not set, `maxConcurrent` caps each model as before; once set, `maxConcurrent` is ignored.
- **Auto picking and backup lanes** (0.7.0): a launch without agent and model takes the first free lane of its purpose whose model passes every rule (role, data rule, independence, daily limit); without lanes, the first model with room in settings order. A lane marked `backup` is used only when no main lane's model may take the work; busy main lanes do not open it.
- **Daily limits** (`providers[].dailyLimits`, per role): most workers the plugin may launch per UTC day for that provider and role. 0 or missing = no limit. Failed launches do not count. Resets at 00:00 UTC.
- Refusals for a busy lane or a used-up daily limit list what else has room and fits the task (role, data rule, independence, lanes, daily limits): free lanes lowest first, or models with room when lanes are not set. When only the fallback reviewer may judge the work and it has no room, the work waits; limits are never bypassed.

### Lane waitlist (0.8.0)

- A launch refused **for lack of room** leaves a waiter, and the refusal ends with "Queued: the Orca plugin will wake you on this task when a <role> lane frees (or the daily limit resets). Don't poll or retry before then." Room refusals are: auto finding every allowed lane busy or its provider's daily limit used, and an explicit launch whose model has no free lane, a full `maxConcurrent` cap or a used-up daily limit when no other lane or model that fits the task has room either (if one has, the refusal names it and nothing is queued).
- **Policy refusals never queue**, because a free lane cannot fix them: the data rule, the model allowlist or role, independence and review rules (including "only the fallback reviewer may judge it"), no lanes set for the role, a model without a lane of the role, a model with only backup lanes, and auto refusals where nothing in the settings may take the work. A busy worktree, a CLI failure or bad arguments do not queue either.
- One open waiter per task and purpose (table `lane_waiter`, migration 005): the task, the agent that was refused (the one woken), purpose, data class, the judged work for independence, `limited` providers and any explicitly requested agent and model. A repeat refusal updates it and keeps its place in the queue and its expiry.
- Every minute the job goes through open waiters oldest first and, using the launch's own auto-pick (lane use, role, data rule, independence, daily limits, backup rule), wakes the agent on the task when a launch would succeed now: "An Orca <role> lane is free now: launch again with orca_worker_launch, leaving out agent and model." (idempotency key `orca-lane-free:<waiterId>:<attempt>`). A woken waiter softly holds the lane it would take for 10 minutes, so one free lane wakes one waiter; the hold only affects who is woken, not launches. Without a launch by then it may be woken again, at most 3 times, then it closes as `gave_up` (a refusal after the last wake starts a fresh waiter).
- Waiters close on a successful launch for the same task and purpose (`launched`), when the task is done or cancelled (`issue_closed`) or no longer visible (`issue_not_visible`), and 6 hours after the first refusal (`expired`). A wake the host refuses counts as an attempt and lets the lane go.
- `orca_lanes` shows "waiting: n tasks queued for a lane (oldest …)" per role (data `roles[].waiting: {count, oldestMs}`); `lanes-status` has `roles[].waiting` and `oldestWaitAt`; the lanes page shows "Waiting: n" under each role.

### Failed workers and verdict hand-off (0.9.0)

- **No result is not done.** When a watch sees a worker finish, the plugin checks it left a result. OpenCode workers have no transcript Orca can read (`agent read` answers `agent_no_transcript`), and when OmniRoute refuses the request (HTTP 503 "at concurrency capacity", 429, quota) OpenCode ends the turn: Orca says `done` with an empty or progress-only last message. The plugin reads the worker's rendered terminal screen (`terminal read --screen`); a screen that ends with an `Error:` block fails the worker as `provider_error` (provider, capacity, rate-limit or quota text) or `no_result` (another error). A worker with no last message and no transcript also fails as `no_result`. A failed worker gets a "**Orca worker produced no result**" comment that quotes the error and says "worker produced no result — provider capacity error; relaunch with `orca_worker_launch` (leave agent and model out; the lane picker will choose), or wait", a wake (`orca_worker_no_result`), its terminal closed and its record closed with that reason, so its lane is free. Failed workers do not count toward the daily limits. `orca_worker_read` on one says it produced no result; on a worker with no transcript it falls back to the terminal screen.
- **Superseded records.** A finished worker whose watch fired is closed as `superseded` once the agent launches a newer worker for the same task and role. Before, the newer worker's watch on the same worktree kept the old record open indefinitely.
- **Verdict hand-off.** A review, QA or security verdict often has its own task next to the task that waits for it (not a child or blocker), and agent @-mentions no longer wake anyone in Paperclip. The minute job reads the tasks the plugin ran review, QA or security workers on (workers launched in the last 7 days, not yet handled; at most 25 task reads per tick, least recently checked first). When one is done, it comments on and wakes (`orca_verdict_task_done`, key `orca-handoff:<verdict task>:<waiting task>:<done time>`) the assignee of each task linked by what the plugin recorded at launch: the task of the worker named in `reviews`, the task named in `reviews` or judged (column `reviews_issue_id`, migration 006), and, for such a dedicated verdict task, its parent. No text matching. Closed or unassigned tasks, and tasks assigned to the verdict task's own assignee, are skipped; a run already active on the task absorbs the wake. The workers are then marked (`handoff_at`, migration 007) so it fires once; a verdict task done more than an hour before the check first saw it (for example before deploy) or cancelled is marked without a wake.

### Settings page

Company settings, "Orca bridge" (`/company/settings/orca`). Top to bottom: a save bar (Discard, Reset to defaults, Save; Save is disabled while there are errors, listed in a red box); **Providers, models and roles**, a matrix with a row per provider (name, default role checkboxes, Add model) and its models nested below (model dropdown filled from the catalog or "Other (type it)", launcher dropdown, provider dropdown, role checkboxes greyed when inherited, max at once, sensitive data Allowed/Never, move up/down, remove); a **Workers per day** row under each provider (one number per role the provider or its models can take; 0 = no limit); **Lanes per role**, with a button that loads a proposal from today's caps (you review it and Save; nothing is applied silently), then one card per role with add, remove, reorder and a model dropdown per lane (only models with that role), and a per-model total across roles; **Who reviews what**, one box per rule with a "work done by" dropdown (any work, a provider, a model) and an ordered reviewer list (preferred first, then fallbacks); **Cleanup** toggles. Saving writes the plugin config through Paperclip's own API with your session and leaves the other keys alone.

The model catalog is discovered from read-only files: OpenCode models from `providers.<name>.models` in `~/.config/opencode/opencode.json` (as `<name>/<id>`; model names such as "GLM-5.3" hint the provider), Codex models from the `model` and `review_model` lines of `~/.orca/codex/config.toml`, Claude models from a built-in list, plus every model already in the settings. Paths come from `orcaHome` or `opencodeConfigPath` / `codexConfigPath`.

### Lanes page (0.5.0)

**Orca bridge** in the main left menu opens `/<company>/orca-bridge`: how many Orca workers are active right now for the company.

- **Active by role:** Development (implement), Review, QA, Security, Plan, each with how many are open and how many tasks wait for a lane ("Waiting: n", with the oldest wait, 0.8.0); a "Watched (no role)" tile appears when sessions registered with `orca_watch_add` are tracked.
- **Model lanes:** every model in the settings, idle ones included: active / cap (or "no cap"), provider, what its active workers are doing (for example "1 review, 1 security") and open workers. A full lane is marked. Lanes removed from the settings still show while they have open workers.
- **Active workers:** task (link), model, role, Orca state and how long it has run, longest running first.

- **Lanes by role** (0.6.0, when role lanes are set): each lane number with its model and provider, busy (task link) or free.
- **Daily limits** (0.6.0): launches today per provider and role against the limit, and when they reset (00:00 UTC).
- **History** (0.6.0): 24h / 7d / 30d. A stacked bar chart of average busy lanes per model (hourly buckets for 24h, 6-hour for 7d, daily for 30d, UTC), with today's lane total as a line; tables per model (lanes, average busy, use %, peak at once, launches, worker-hours, top roles), per role and role lane set, and per provider. Busy time runs from launch until the watch saw the worker finish, else until it was closed, else now. Capacity is today's settings applied to the whole range. Data from the `lanes-history` handler (`{companyId, range}`), read only, no Orca CLI call. Refusals are not recorded, so they are not shown.

Active means what the lane cap means at launch: the worker's Orca session is `working`, or it has not reported yet and was launched less than 10 minutes ago. Only workers the plugin launched count against a lane. The page refreshes every 30 seconds while visible and has a Refresh button. Data comes from the `lanes-status` handler (one `orca agent list` per request; read only). If the CLI fails, the page shows the error and the open workers on record with their state unknown.

### Automatic cleanup (in the minute job)

- **Sessions:** a finished worker that left no result is closed at once (0.9.0, see above); a finished, reported worker is closed as `superseded` when a newer worker for the same task and role is launched. Otherwise a tracked worker is closed once it is `done`, its watch fired with outcome finished, no new watch or send exists for it, and either it was collected with `orca_worker_read` or `closeAfterHours` passed since the watch fired. Working, waiting and blocked sessions are never closed. Chats cannot be closed from the CLI and are only forgotten. Routine closes post nothing; they are logged.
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
| `lanes` | Not set (each model's `maxConcurrent` caps it). Set on the settings page: `{ implement: [{ model: "codex:codex-smart" }, ...], review: [...], qa: [...], security: [...], plan: [...] }` |
| `providers[].dailyLimits` | Not set (no limits). `{ review: 12, ... }` per role; 0 = no limit |
| `providers`, `models`, `reviewRules` | Edited on the settings page (defaults follow the company model-lane policy). Old `modelRules` / `sensitiveAllowedModels` / `sensitiveDeniedModels` are migrated on read. |
| `opencodeConfigPath`, `codexConfigPath` | Catalog sources; default under `orcaHome` |
| `autoCloseSessions` | true |
| `closeAfterHours` | 2 |
| `autoRemoveMergedWorktrees` | true |
| `autoCloseUntrackedSessions` | true (close finished sessions the plugin did not launch) |
| `untrackedCloseAfterHours` | 6 |
| `untrackedCloseBatch` | 10 per poll |
| `workspaceRoots` | `["/home/paperclip/orca/workspaces"]` |
| `keepSessionPatterns` | `["bot:", "healthcheck"]` |
| `mainBranches` | `{}`; repos not listed try `main`, then `master` |

## Capabilities

`agent.tools.register`, `jobs.schedule`, `issues.read`, `issue.comments.create`, `issues.wakeup`, `database.namespace.read|write|migrate`, `instance.settings.register` (settings pages), `ui.sidebar.register` and `ui.page.register` (menu entry and lanes page, 0.5.0).

## Storage

Tables `watch` (migration 001), `worker` and `worktree` (migration 002; role columns 003; the role lane number, 004), `lane_waiter` (005), the judged task of a review, QA or security worker (`worker.reviews_issue_id`, 006) and whether its verdict hand-off is done (`worker.handoff_at`, 007) in the plugin's database namespace. The job and the tools share it; closing a watch is a conditional `UPDATE ... WHERE status='active'`, so two ticks cannot both fire the same watch. Statuses: `active`, `finished`, `expired`, `removed`.

## Develop

```
npm install --ignore-scripts
npm --prefix node_modules/@embedded-postgres/linux-x64 run postinstall   # test Postgres
npm run typecheck && npm test && npm run build && npm run pack:check
```

Install the built folder with the Paperclip plugin installer (not done by this repo). Migrating from the shell bridge: re-register live watches with `orca_watch_add`, then stop `orca-bridge.timer`.

The UI is the settings page and the lanes page; watches are visible through `orca_watch_list`.

## Untracked session cleanup (0.3.1)

Finished sessions the plugin did not launch are closed when: state `done` and idle past `untrackedCloseAfterHours`; terminal with a handle (chats are skipped); worktree under `workspaceRoots`; no `keepSessionPatterns` match (case-insensitive, over title, pane, workspace, repo, path); no live session in the same worktree; worktree clean or gone; not tracked by an active watch or open worker. Worktrees are never removed here. Dry run: `POST /api/plugins/mzaferyahsi.orca/data/cleanup-preview` with `{"params": {"companyId": "..."}}`.

## Usage and cost

With Usage Pricing 0.5.0 or later installed and set up, the Orca bridge page and the task's Orca tab show tokens and estimated cost per worker. Workers on `orca-*` combos are measured from OmniRoute's request log, Claude and Codex workers from their session files. Other models show "usage unknown".
