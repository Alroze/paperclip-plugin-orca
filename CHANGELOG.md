# Changelog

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
