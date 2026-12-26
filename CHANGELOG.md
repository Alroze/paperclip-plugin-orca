# Changelog

## 0.5.0

- Main left menu entry **Orca bridge** (slot `sidebar`) opening a lanes page at `/<company>/orca-bridge` (slot `page`). The page shows, for the current company: active workers per role (Development, Review, QA, Security, Plan, and watched sessions with no role when there are any); every model lane from the settings with active against its cap (or "no cap"), provider, which roles its active workers are doing and how many are open, so idle lanes and their caps are visible too; and the active workers, longest running first, with a link to the task, model, role, Orca state and how long each has run. Refreshes every 30 seconds while the tab is visible, and on the Refresh button.
- "Active" is the same rule the lane cap uses at launch (`isRunning`, now shared from `ops.ts`): the Orca session is `working`, or the worker has not reported yet and was launched less than 10 minutes ago. Lane membership is the cap's own test (`inLane`: launched by the plugin under that model entry). Workers without a purpose implement only if the plugin launched them (shared `workerRole` / `isImpl`).
- New data handler `lanes-status` (`{companyId}`): one `orca agent list` per call, read only. When the CLI fails it returns the open workers on record with active counts unknown and `cli.ok: false` plus the error, and the page says so.
- New capabilities: `ui.sidebar.register` (the menu entry) and `ui.page.register` (the page). An install that already has 0.4.x needs these approved on upgrade.

## 0.4.2

- A review may name a task in `reviews`, for work done outside a plugin worker (for example commits made in the agent's own run). The reviewer is checked against every implementing worker known on that task; with none known, the implementer is unknown and only the fallback reviewer may review it.

## 0.4.1

- Fallback reviewer (setting `fallbackReviewer`, default `claude:claude-sonnet-5-6`, chosen under "Who reviews what"). It may review, QA or security-check work only when no listed model with that role is independent of every implementer (for example Anthropic, OpenAI and local Qwen all worked on it), or when the implementer's model is unknown because the session was only watched. It never judges work its own model did. The launch result and task comment say the fallback was used and why; any other model is refused with the fallback named.

## 0.4.0

- Works on private tasks the calling agent can see. Needs the Paperclip build that lets a plugin act for an agent (feat/plugin-agent-issue-privacy): inside an agent's tool call Paperclip uses that agent's visibility, and the poll job names the agent that registered the watch or worker (`actingAgentId`) when it reads, comments on and wakes a task. Paperclip accepts that only while the agent is still the task's assignee. Older Paperclip builds ignore the option, so private tasks stay out of reach there.
- After a reassignment (or when the registering agent is gone) the poll job reads the task without acting: an open task is commented on and woken as before; a private one is skipped, its watch finished with outcome `issue_not_visible` and a warning in the plugin log.
- A task the plugin can't reach is again reported plainly: "Task X was not found, or it is not visible to you." (replaces the 0.3.2 private-task refusal).
- Build: the bundled plugin SDK is patched to forward `actingAgentId` on issue get, comment and wakeup (`scripts/sdk-acting-agent.mjs`); the build fails if a new SDK version no longer matches.

## 0.3.2

- A task the plugin can't see now gets a clear refusal: it may be private, Paperclip hides private tasks from plugins, and private tasks don't use Orca workers.

## 0.3.1

- Automatic cleanup now also covers finished Orca sessions the plugin did not launch. A session is closed only when it is `done` and idle for `untrackedCloseAfterHours` (6), is a terminal with a handle, its worktree is under a `workspaceRoots` folder, it does not match `keepSessionPatterns` (`bot:`, `healthcheck`), no other session in its worktree is live, the worktree is clean (or gone), and no active watch or open worker tracks it. At most `untrackedCloseBatch` (10) per poll, oldest first. Chats are skipped and counted. Worktrees are never removed by this sweep; each close is logged, no comments are posted.
- `autoCloseUntrackedSessions` (default true) switches it off.
- Dry run: `POST /api/plugins/mzaferyahsi.orca/data/cleanup-preview` with `{"companyId": ..., "params": {"companyId": ...}}` lists what would be closed and why each other session is kept. Closes nothing.
- Settings page: the new options in the Cleanup section.
- The poller now lists agents each minute even when nothing is tracked (unless the sweep is off). Capabilities unchanged.

## 0.3.0

- Settings page (company settings, "Orca bridge"): providers, models and roles matrix with caps and the sensitive-data rule, review rules with ordered reviewers, cleanup toggles. Provider and model dropdowns come from a read-only catalog (OpenCode config, Codex config, built-in Claude list).
- Providers are first-class and separate from the Orca agent kind. Roles (implement, review, qa, security, plan) per provider with per-model override; `orca_worker_launch` takes `purpose` and `reviews`.
- Independence principle enforced in code: a review, QA or security worker never shares the model or provider of the work it judges; refusals list the allowed models. Settings that pair the same provider are rejected.
- Fix: launch stored the worktree name as `repo`; it now stores the repository name (via `repo list`) and uses it for `mainBranches`.
- Migration 003: worker `purpose`, `provider`, `reviews_worker_id`. Old `modelRules` and sensitive lists migrate on read.

## 0.2.0

- Worker tools: `orca_worktree_create`, `orca_worker_launch`, `orca_worker_read`, `orca_worker_send`, `orca_worker_close`, `orca_workers_list`, `orca_worktree_remove`.
- Launch enforces the sensitive-data rule (deny list wins), the model allowlist per agent kind and lane caps from settings, auto-registers the watch and comments on the task.
- Automatic cleanup in the minute job: close finished sessions (collected, or after `closeAfterHours`) and remove merged, clean worktrees of tracked workers.
- Migration 002: `worker` and `worktree` tables. New settings: `modelRules`, `sensitiveAllowedModels`, `sensitiveDeniedModels`, `autoCloseSessions`, `closeAfterHours`, `autoRemoveMergedWorktrees`, `mainBranches`.

## 0.1.0

- Agent tools `orca_watch_add`, `orca_watch_list`, `orca_watch_remove`.
- `poll` job (every minute): one `orca agent list --json` per tick, comment plus explicit wake-up when a worker finishes, needs attention, closes or the watch expires.
- Watches in a plugin database namespace; instance settings for the CLI path, HOME, debounce, expiry and failure alert.
