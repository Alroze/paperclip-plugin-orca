# Changelog

## 0.24.0

- **Signed reviews bound to the commit.** When a review, QA or security worker launches, the plugin records the worktree commit. When it finishes, the plugin compares three things: that commit, the commit at finish, and the commit the report names (`Reviewed: <sha> on <base>`). It also checks that nothing was uncommitted. If all match, it signs a record with its own Ed25519 key: verdict, commit, base, worker, model, provider, role and a hash of the report file. The record is posted on the task ("Signed review"). On a mismatch the comment says "Not signed" and why. Records live in `review_attestation`; the key is created on first use in `signing_key`.
- **`orca_review_lookup`** (new tool, read only): the signed records of a task, for one commit or all, with the signature checked. Agents rely on these, never on comment text. A verdict counts only for its exact commit; any new commit needs new signed reviews.
- **All three signed PASS.** When review, QA and security all have a signed PASS on the same commit, the plugin posts one note and wakes the assignee to push exactly that commit.
- **Verdicts in parallel.** When a check loop with an auto-review passes, QA and security launch together with the review, on the same worktree and commit (`parallelVerdicts`, default on).
- **Split at round 3.** A check loop that would need a third build round stops with "split the slice" instead (`splitAtRound`, default 3, 0 = off). The commits so far are kept.
- **Security check in plan review.** The plan reviewer also checks the "Would block" list for authorization, fail-closed paths, secrets and personal data, and migrations and grants. It stays on review lanes. On security lanes it would always fall back to Claude Sonnet, because no implementer exists yet at plan time.
- **Limit:** the signing key is in the plugin's database, and agents on this host run as the same Unix user. The signature proves a record came from the plugin rather than from comment text. It does not protect against a deliberate database write.

## 0.23.1

- **Wake again when a result was not collected.** When a worker's result arrives while the assignee still has a run open on the task, Paperclip merges the wake into that run, which often ends without reading it. Nothing then woke the assignee until a backstop: 253 merged wakes in the 3 days before this release, and a quarter waited over 2.5 hours. The plugin now checks 10, 20, 40 and 80 minutes after "Orca worker finished" or "Orca worker produced no result". While the assignee has not commented, changed the task's status or launched a new worker, the plugin wakes it again (reason `orca_result_not_collected`). It stops at once when the task was reassigned or closed, or when its comments can't be read (private tasks). It only shortens waiting; the flow and the review bar are unchanged. Pending checks are kept in memory, so after a plugin restart the monitor backstop still applies.
- **New capability `issue.comments.read`** (read only), used for that check. Approved by the user on 2 Jan 2027.

## 0.23.0

- **Builders try to break their own change.** Every build round's brief now asks the builder, after the checks pass, to attack each "Would block" case with the input or state it names, to break the code once on purpose and confirm a test fails, and to reread the whole diff against the base as an outsider would (out-of-plan changes, leftover debug lines, real-looking personal data or secrets in tests or logs). It is the builder's own check and never a verdict; the independent review is unchanged. The idea comes from PathGuided's Modulator; the tool itself is not installed.
- **Evidence table.** Every build round ends its final message with a requirement | test | result | commit table, plus the full SHA of the last commit and its base. Missing evidence and commit mix-ups were the most common Security return in the 14 days before this release.
- **Named attack cases in plan review.** Each "Would block" line must name the concrete input or state to attack (another household's id, a user without the role, a cancelled or repeated request, an unknown state). When the repository has `docs/security-principles.md`, the reviewer uses its principles and cites their numbers.
- **Exact commit on reports.** Review, QA and security reports give `Reviewed: <sha> on <base>` as their second line. The plugin also stamps the worktree HEAD, and whether it had uncommitted changes, on the posted report.

## 0.22.2

- **Report files for reviews.** Review, QA and security workers get a brief section telling them to write the whole report to `.orca-plan/reports/<worker id>.md` in the worktree (git-ignored, the only file they may write). The first line is `VERDICT: PASS` or `VERDICT: BLOCK`, then every finding with its evidence. When the worker finishes, the plugin posts the file, quoted, in the "Orca worker finished" comment (up to 40,000 characters) as the durable result. A final message cut short or a lost transcript no longer loses a verdict, which happened three times on 2 Jan. Plan reviews are unchanged, because they write into the plan.
- A worker with an empty final message but a report file counts as finished, not "no result". Provider errors still fail as before.

## 0.22.1

- **Sub-agents per lane.** A development lane can carry its own `subagents` (1–8), set in the lane editor. Lanes without one use the plugin setting, which is now also on the "Lanes per role" tab. A launch's `loop.subagents` can lower the count but never raise it. The count is decided when the round's lane is known, so each round follows its own lane.
- **Sub-agent rows.** The task tab (active and history) and the Loops page show the Claude sub-agents a worker ran, under its row. Each row shows its task line, model, state (finished, working, or stopped without finishing), time, tokens, and its final reply, shortened to 300 characters and redacted. They are read from the transcripts and the `.meta.json` files Claude Code writes, read-only. Codex and opencode sub-agents aren't shown.
- Unticking "Backup" on a lane no longer drops its other settings (`only`, `subagents`).

## 0.22.0

- **Sub-agents per implementation round.** A new setting, `subagents` (1–8, default 1), caps how many sub-agents one check-loop round may run in parallel. A launch may ask for fewer with `loop.subagents`, but never more than the setting. Above 1, the round brief tells the lead to split the open plan items by file group across sub-agents, each on an isolated copy of the worktree. The lead then brings their commits together, ticks the items and runs the checks itself. One lane and one review, as before.
- **File groups in plans.** Planners tag every checklist item with a file group (`[G1]`, `[G2]`, …). Two groups never touch the same file. The plan reviewer merges any groups that do.
- **"Would block" list.** The plan reviewer adds a `### Would block` list: the cases an independent code review would block for, each tied to a checklist item and test. The review bar doesn't change, but the implementer knows what it will check.
- **Pipeline validators.** Every round brief asks the implementer to run the repository validators its CI runs for the changed files, and to go through the block list before finishing.

## 0.21.1

- **Reserved lanes come first.** Auto-pick's even spread (0.16.0) sorted by today's use, so a busy reserved lane lost to a less-used shared lane, and BYO-AI rounds landed on `orca-developer-*`. A free lane reserved for the task now always comes before shared lanes.

## 0.21.0

- **Reserved lanes.** A lane entry can carry `only: ["ALR-123", ...]`: just those tasks may use it, for auto-pick and explicit launches alike, and every other task skips it (lane numbers stay the same). The lane waitlist applies the same rule. Used on 1 Jan for Claude implementation lanes reserved for the BYO-AI slices.

## 0.20.3

- **A loop round that changes nothing stops instead of going to review.** The rule "green twice with the same unticked items goes to review" (0.19.3) now compares the worktree (HEAD plus uncommitted changes, plan folder excluded) with the previous round. If nothing changed, the loop stops with "Check loop stopped: no progress" and wakes the assignee. On 1 Jan an ALR-1558 fix loop went green twice without a single change, and its review only found that out after about an hour.

## 0.20.2

- **A finished plan no longer stalls a new loop.** When a loop starts on a worktree whose plan file is fully ticked (an earlier round's finished checklist), the file is moved aside to `<task>.done-<time>.md` and the new loop plans from scratch. On 1 Jan the ALR-1558 fix worker found the old restore-only checklist, asked which plan to follow, and waited about 1 h 40 min.
- **Follow-ups reach terminal workers again.** `orca_worker_send` typed through `orca orchestration send`, which now needs a sending terminal the plugin does not have, so every send to a terminal worker failed with "Command failed". It now uses `orca terminal send` into the worker's own terminal. A multi-line or long follow-up is written to `.orca-plan/followup-<task>-<time>.md` (kept out of git), and the terminal gets one line pointing at it.

## 0.20.1

- **The worker's result survives a lost transcript.** When a worker finishes with a final message longer than the 400-character excerpt, the "Orca worker finished" comment now also quotes the whole message (up to 12,000 characters), so a reviewer's PASS or BLOCK at the end is never lost. On 1 Jan two ALR-1558 reviews finished, but Orca no longer had their transcripts when the Developer came to read them, so both verdicts were lost.

## 0.20.0

- **Two-step planning in the check loop.** The plan role (Opus) now does the hard thinking: it studies the code and writes the approach (design decisions, rejected alternatives, risks, coarse steps) with no checklist. A new **plan detail** role (Sonnet) then turns that approach into the fine-grained checklist that smaller models implement. After that, the independent plan review and the build rounds run as before. The reviewer is checked for independence against the checklist writer.
- `loop.complex` (default true). Set it to false for a small, well-understood fix: the plan detail role writes the whole plan and the plan role is not used, which saves Opus.
- A plan file that already has an approach but no checklist starts at the plan detail step.
- New role `detail` in lanes, daily limits, the settings page and the Lanes and History pages.

## 0.19.4

- Every round's brief now says plainly that the git-ignored plan file must still be edited, and that each finished item must be ticked, including items an earlier round already did. Workers on ALR-1051 and ALR-1558 did the work but left the boxes empty.

## 0.19.3

- **Check loop: no wasted rounds over unticked boxes.** When the checks pass twice in a row with the same plan items still unticked, the loop sends the work to review (which judges those items) instead of launching more rounds. The next-round brief also says to tick an item that is already done. This happened on ALR-1558, which used three extra rounds.

## 0.19.2

- **The Orca bridge settings page has tabs:** Models and roles, Lanes per role, Who reviews what, Claude reading and Cleanup. Save, Discard and the list of problems to fix stay above the tabs, so a problem on another tab is still shown.

## 0.19.1 (2027-01-01)

- **The Orca bridge page has tabs:** Lanes now, Check loops, Usage and cost, History and Capacity changes. The page remembers the last tab, and the tabs work with the arrow keys.
- **New "Check loops" tab.** Each loop of the last 48 hours shows its task, status (planning, plan review, building, running checks, green to code review, stopped), the current round, plan progress (items done of total) and a start time. Expand a loop to see each step with its model, start, duration and result, including each round's check result. Running loops come first, and the tab refreshes every 30 seconds.
- Each loop step now records how it ended and a one-line note (the check result, or why it stopped). No migration.
- Restart safety: a step is marked done before the next worker is launched, so a crash in between cannot start it twice. A step left "checking" after its loop already moved on is closed, not run again. A check interrupted by a plugin restart resumes on the next tick instead of after 45 minutes.

## 0.19.0 (2027-01-01)

- **Check loop: plan, plan review, then build until green.** `orca_worker_launch` takes `loop: {checks, maxRounds?, timeoutMinutes?, plan?}` for implementation.
  - **Plan:** a planning worker (plan lane) reads the brief (the specification) and the code and writes a micro-task checklist to `.orca-plan/<task>.md`. Each item names its files, exact names and types, its tests and "done when". No code is changed.
  - **Plan review:** an independent reviewer on a different model and provider (the usual review rules, judging the planner) checks the plan against the specification and the code. It fixes gaps, wrong assumptions, oversized items and missing tests in place, and adds a `## Plan review` section.
  - **Build:** implementation rounds work through the plan with a fresh session each round. After each round the plugin runs `checks` in the worktree itself. Red, or plan items still open: the next round starts with the failing output. Green with the plan complete: the auto-review starts. At most `maxRounds` (default 4); then the loop stops and the assignee is woken once.
  - A plan file that already has items skips planning; without the review section it is still reviewed first.
  - The plan folder is added to the repository's `info/exclude`, so plans are never committed.
  - Agents are woken once, when the loop ends, not after each round.
- New setting `requireLoop` (default off): implementation launches must use the loop.
- A check step lost to a restart is run again after 45 minutes. Migration 012 adds `worker.loop` (additive). No new capability.

## 0.17.0 (2026-12-31)

- **Usage and cost of Orca workers.** The Orca bridge page has a "Usage and cost" section (by lane, model and role; today UTC and the last 7 days), and the task's Orca tab shows tokens and cost per worker. Billed (gateway) and API-equivalent (Claude subscription) amounts are kept apart. A worker whose usage cannot be measured says "usage unknown".
- The Usage Pricing plugin (0.5.0 or later) prices the usage and reports it here through two new board-only routes: `GET /usage/workers` (which workers ran, with the token counts of Claude and Codex workers) and `POST /usage` (the priced hourly usage). Both use the existing `api.routes.register` capability.
- Claude and Codex token counts are read from this machine's session files (`~/.claude/projects`, `~/.orca/codex/sessions`, `~/.codex/sessions`), matched to a worker by its worktree and start time. Only counts and model names are read out; no message text leaves the files.
- Migration 011 adds `worker_usage` (additive). No new capability.

## 0.16.0 (2026-12-31)

- Auto lane picking spreads work evenly. Among the free lanes whose model may take the work, it now takes the one with the fewest launches of that role today, then the least recently used, then lane order. Before, it always took the first free lane, so low-numbered lanes did most of the work. Backup-lane, independence, sensitive-data and daily-limit rules are unchanged.

## 0.15.0 (2026-12-31)

- Worktree cleanup no longer depends only on a merge into main. A clean worktree whose task has been done or cancelled for 6 hours or more is removed too: squash merges, review/QA/security worktrees and abandoned attempts were never "merged", so 256 worktrees of done tasks (about 47 GB of workspaces in total) had piled up. Orca keeps the local branch, so no commit is lost. Worktrees with uncommitted or untracked changes are still kept.
- A tracked worktree that is already gone from disk stops being tracked (`missing_on_disk`) instead of being re-checked forever.
- The task is read only when the merge rule alone cannot decide; worktrees with no tracked worker are re-checked every 10 minutes, not every tick.

## 0.14.0

- **Auto-review chain.** `orca_worker_launch` takes an optional `autoReview {brief, verify}` for implementation workers. When that worker finishes with a result, the plugin launches the independent review itself, in the same worktree, with the same data class and `reviews` set to the implementation worker; lane picking, independence and daily limits apply as for any launch. The assignee is not woken for the implementation (the review's finish wakes them), which saves a run that would only launch the review. If the review cannot start (no lane, task reassigned, a refusal), the task says why and the assignee is woken at once. The request is tried once. Failed or attention outcomes never chain.
- New column `worker.auto_review` (migration 010, additive).

## 0.13.0

- **CEO capacity tools**, so the company can tune its own capacity without a human.
  - `orca_capacity_status` (read only, any agent): per Paperclip agent the max concurrent runs, tasks in progress ("running"), waiting tasks ("queued") and the age of the oldest one; per Orca role the lanes per model, active and open workers and waitlisted launches; Codex weekly usage and reset time (OmniRoute quota, else the guard estimate); and the bounds below. The host gives plugins no heartbeat-run counts, so agent running/queued are task counts.
  - `orca_lanes_adjust` (CEO only): add or remove 1-2 lanes of one role for a model already in the model list whose id starts with `omniroute/orca-`. Never adds models or providers, never changes roles, sensitivity, provider, review rules or fallback. Per model per role at most 10 (implement), 6 (review), 4 (qa), 4 (security), 2 (plan); a role never drops below 1 lane; the model's `maxConcurrent` can only be raised, up to its lane count and 12. Needs `reason` (10+ characters) and `issueId`.
  - `agent_runs_adjust` (CEO only; Developer at most 6, others at most 3, minimum 1, step 2, one change per agent per 30 minutes) is implemented and tested in `src/capacity-tools.ts` but **not registered**: the host has no plugin capability that updates an agent's runtime config (`agents.*` offers read, pause, resume, invoke and managed agents only). It is registered once the host adds one.
  - CEO only means the calling agent's id (set by the host from the run) must be in `capacityAgentIds`; others are refused with a message.
  - Every change posts a comment on the given task (old -> new and reason) and writes an audit row; the last 20 show in a "Capacity changes" section on the Orca bridge page.
- **How lanes are persisted.** A worker cannot write its own saved config (`ctx.config` is read only), so a lane change is stored as an overlay in the plugin database and applied over the saved settings (compare-and-set on a version, config re-read before each write; the audit row keeps the previous lanes to revert by hand). The overlay remembers a hash of the saved lanes and caps it was made on: when the board saves different lanes or caps in the Orca settings, the overlay is ignored and the board's value wins. The settings page shows the saved lanes, not the overlay; the bridge page and the tools show the effective ones.
- New config keys (board editable): `capacityAgentIds`, `capacityLaneCaps`, `capacityMaxConcurrentCap`, `capacityDeveloperRunsCap`, `capacityOtherRunsCap`.
- Migration 009 adds `capacity_overlay` and `capacity_change` (additive).
- New capability: `agents.read` (read only; lists agents and their run limit for `orca_capacity_status`). Needs approval on upgrade.

## 0.12.0

- **"Orca" tab in the task side panel.** The default task layout hides the tab strip, so neither the 0.11.0 tab nor the 0.11.1 header strip showed there. The `orca-issue-tab` detail tab now opts into the task side panel (`taskSidePanel`, launcher label "Orca"), so it is offered beside every task in the side panel launcher and shows the same sections as before (active workers, history, review links). It is offered for every task the plugin can read, also one without Orca work, so it can always be opened; a task the plugin cannot read does not get it.
- New scoped API route `GET /issues/:entityId/orca-available` (board only, company resolved from the task) answers `{ "available": true | false }`. The worker reads the task through the host and does no Orca CLI call.
- The 0.11.1 header strip (`taskDetailView` slot `orca-issue-panel`, `OrcaIssuePanel`) is removed. The shared components stay.
- **Needs a host with `taskSidePanel` for issue views** (paperclipai/paperclip#24120, backported in the fork deploy of 2026-12-29). `npm run validate:manifest` checks the manifest with that host's `@paperclipai/shared` (`PC_SHARED_ENTRY`, default the 2026-12-29 deploy worktree); the installed 2026.1221.0 schema rejects an issue `taskSidePanel`.
- New capability: `api.routes.register` (for the availability route). Needs approval on upgrade.

## 0.11.1

- **Orca panel in the task header for the chat layout.** The default task layout hides the tab strip, so the 0.11.0 tab was not visible. A second slot (`taskDetailView`, "Orca") shows a one-line summary at the top of every task (for example "Orca · 2 working · 12 finished · Development lane 2"), collapsed by default; "Show" expands the same sections as the tab (active workers, history limited to the newest 10 with a note about the rest, reviews). Open or closed is remembered per browser. It refreshes every 20 seconds only while the browser tab is visible. A task without Orca work shows one muted line; a task the plugin cannot read shows nothing. The tab stays for the classic layout. No new capabilities.

## 0.11.0

- **"Orca" tab on the task page.** A read-only tab shows the Orca work of the task: counts of active and finished workers and the lanes in use; active workers (purpose, model and provider, lane, start and elapsed time, Orca or watch status, worktree, terminal or session); history of the last 50 finished workers (outcome such as collected, closed by the agent, no result, provider error, timed out, replaced, gone; duration; model); and review links in both directions (another task's worker reviewing this task, or this task's worker reviewing another) with the reviewer model, so independence is visible. Refreshes every 20 seconds. The plugin does not store worker messages or verdicts, so none are shown. Keys and tokens are redacted from every text field. A task the plugin cannot read shows nothing.
- New data handler `issue-orca` (company and task id; one Orca CLI list only when the task has open workers). Migration 008 adds two indexes for the task queries. New capability: `ui.detailTab.register` only.

## 0.10.0

- **Subscription limits on the Orca bridge page.** A new card shows, per provider: Codex estimate from the host status file (`limits.json`, read only, written by the host's Codex guard timer): used since the window start, Orca's share today against its daily cap and whether it tripped, the overall guard state, burn rate and the file's age. A missing, unreadable or older-than-30-minutes file shows a note instead of numbers. Claude: the last reading typed into the company settings (new `claudeReading`: percent, read at, resets at) with its age and the Sonnet launches since; nothing is shown as live because no source exists. Capped launches today (exact) repeat the daily-limit counts. New settings `claudeReading` and `limitsFilePath` (optional path override). No new capabilities.

## 0.9.0

- **A finished worker with no result fails instead of counting as done.** OpenCode (`omniroute/nvidia-free`) workers that hit OmniRoute's HTTP 503 "upstream concurrency capacity" ended `done` with nothing readable (`agent read`: `agent_no_transcript`; empty or progress-only last message), the plugin reported "Orca worker finished" and marked them collected, and agents relaunched reviews blindly. When a watch fires the plugin now reads each done worker's rendered terminal screen (`terminal read --screen`) and, when the last message is empty, its transcript. A screen ending with an `Error:` block fails the worker as `provider_error` (provider, capacity, rate limit, quota, 429/5xx) or `no_result`; no last message and no transcript is `no_result`. A failed worker: watch outcome and worker close reason `provider_error`/`no_result`, a "**Orca worker produced no result**" comment quoting the error with "relaunch (lane picker will choose) or wait", wake reason `orca_worker_no_result`, terminal closed (lane free), not counted toward daily limits. A CLI error reading the screen never fails a worker by itself.
- `orca_worker_read` on a failed worker returns an error saying it produced no result; with no transcript and no last message it returns the terminal screen (chrome removed) instead of failing.
- **Superseded worker records close.** A finished worker whose watch fired stayed open while a newer worker for the same task ran in the same worktree (its active watch blocked the auto close). Cleanup now closes it as `superseded` once a newer worker for the same task and role was launched after it fired. Existing stale rows close on the first poll.
- **Verdict hand-off.** The minute job checks tasks the plugin ran review, QA or security workers on (launched in the last 7 days, not yet handled, at most 25 task reads per tick). When one is done, the assignee of each task linked by the plugin's own launch records (the task of the `reviews` worker, the task named in `reviews` or judged, and for such a dedicated verdict task its parent) gets a "**Verdict task done**" comment and a wake (`orca_verdict_task_done`); the workers are then marked so it fires once. Skips closed or unassigned tasks and tasks assigned to the verdict task's own assignee; a verdict task done over an hour before the check saw it, or cancelled, is marked without a wake.
- Migrations 006 (`worker.reviews_issue_id`) and 007 (`worker.handoff_at`). CLI: `screen(handle)`. No new capabilities.

## 0.8.2

- `terminal list` now passes `--limit 10000`. Orca returns at most 200 terminals by default, so once more than 200 were open the plugin could not find a finished worker's terminal: the close only updated the record and the Orca session stayed open. The untracked-session sweep missed them for the same reason.
- A close that finds no live terminal now logs a warning.

## 0.8.1

- Cleanup closes a launch that never got an Orca session (no session bound 2 hours after launch) as `never_started`, without an Orca close call. Such rows held no lane but stayed open forever and inflated the lane history.

## 0.8.0

- **Lane waitlist.** A launch refused for lack of room (auto finding every allowed lane busy or the daily limit used; an explicit model with no free lane, a full cap or a used-up daily limit while nothing else that fits has room) now leaves a waiter, one per task and purpose, and the refusal ends with "Queued: the Orca plugin will wake you on this task when a <role> lane frees (or the daily limit resets). Don't poll or retry before then." Policy refusals (data rule, allowlist and roles, independence and review rules, no lanes for the role, no lane for the model, backup-only lanes, nothing allowed) never queue.
- The minute job wakes the oldest waiter a launch would now succeed for, using the launch's own auto-pick, with "An Orca <role> lane is free now: launch again with orca_worker_launch, leaving out agent and model." (key `orca-lane-free:<waiterId>:<attempt>`), acting for the agent that was refused. A woken waiter softly holds its lane for 10 minutes so one free lane wakes one waiter; at most 3 wakes, then `gave_up`. Waiters close on a launch for the same task and purpose (`launched`), when the task is done or cancelled (`issue_closed`) and after 6 hours (`expired`).
- `orca_lanes`, the `lanes-status` handler and the lanes page show how many tasks wait per role and the oldest wait.
- Migration 005: table `lane_waiter`. Store: `upsertWaiter`, `listWaiters`, `markWaiterWoken`, `clearWaiterWoken`, `closeWaiter`, `closeWaitersFor`. `autoPick` refusals carry `waits` (room vs policy). Manifest: tool and job descriptions only. No new capabilities.

## 0.7.1

- `limited` on `orca_worker_launch` and `orca_lanes`: provider ids the caller reports as usage-limited (for example `["anthropic"]` after a Claude usage limit). Their models count as not allowed, so a backup lane can open (QA or security on Codex when Claude is limited).

## 0.7.0

- **Automatic lane picking.** `orca_worker_launch` no longer needs `agent` and `model`. Leave both out (or pass `model: "auto"`) and the plugin walks the lanes of the purpose in order and takes the first free lane whose model passes every check an explicit launch makes: role, data rule (sensitive work never goes to a never-sensitive model), independence and review rules (using `reviews`), the provider's daily limit for the role, and the backup rule. Without role lanes it walks `models[]` in order with the `maxConcurrent` caps. When only the fallback reviewer may judge the work (nothing independent, or the implementer is unknown), auto takes the fallback reviewer's lane; if that lane is busy the work waits. Giving only one of agent/model is refused; giving both works as before.
- Auto refusals name every lane tried, in order, and why it did not fit, for example: "Refused: no development lane can take this work now. Tried in lane order: lane 1 codex-smart: busy (ALR-123); lane 2 omniroute/nvidia-free: refuses sensitive data. The work waits until a lane frees or the daily limits reset at 00:00 UTC." When nothing is allowed at all (not just busy) it says the settings need changing instead.
- The launch record and result say how the lane was chosen: "- Lane: auto-picked development lane 2, omniroute/nvidia-free" or "requested ...". The result data has `agent`, `model`, `lane` and `autoPicked`.
- **Backup lanes** (`lanes.<role>[].backup: true`, a "Backup" checkbox per lane): used only when no main (non-backup) lane of the role has a model allowed for the work (role, data rule, independence, daily limit). Main lanes being busy does not open them; the work waits. An explicit launch of a model that only has backup lanes is refused with the main lanes that may take the work. The lanes page, `orca_lanes` and refusal lists mark backup lanes.
- `orca_lanes` with `purpose` shows the lane auto would pick now ("Auto would pick now: development lane 2, omniroute/nvidia-free (opencode).", data `autoPick`), and each lane's verdict uses the same checks as auto.
- Manifest: `agent` and `model` are optional on `orca_worker_launch`; its description and `orca_lanes`' tell agents to leave them out. No new capabilities.

## 0.6.0

- **Daily limits per provider and role.** `providers[].dailyLimits` (`{ implement?, review?, qa?, security?, plan? }`, whole numbers; 0 or missing = no limit). The unit is workers the plugin launched per UTC calendar day for that provider (the provider of the launched model entry) and role (the launch `purpose`); failed launches do not count. `orca_worker_launch` refuses once the day's count reaches the limit, for example "Refused: OpenAI has used its daily review limit (12 of 12 today, resets 00:00 UTC).", followed by the other models (or free lanes) that fit this task and have room, or "Nothing that fits this task has room now; the work waits until a lane frees or the daily limits reset at 00:00 UTC."
- **Role lanes.** New setting `lanes: { implement?, review?, qa?, security?, plan?: [{ model: "agent:model" }] }`. Each role has its own ordered lanes; one lane = one concurrent worker of that role; lane number = position = preference. A launch needs a free lane of its purpose with that model and takes the lowest one; the lane number is stored on the worker (migration 004, column `lane`) and named in the launch comment and result. A running worker keeps its lane; workers whose lane no longer fits after a settings change take the lowest free lane of their model or show as without a lane. A role with no lanes refuses launches ("Refused: no plan lanes are set in the Orca settings."). Without `lanes`, `models[].maxConcurrent` caps each model exactly as before; with `lanes`, `maxConcurrent` is ignored.
- **Independence and room together.** Independence refusals list only reviewers with room (free lanes in lane order when lanes are set). When only the fallback reviewer may judge the work (no independent model, or the implementer is unknown) and it has no room, the launch is refused and the work waits; daily limits and lanes are never bypassed. A daily limit running out does not open the fallback-reviewer path.
- **New read-only tool `orca_lanes`** (`purpose?`, `data?`, `task?`, `reviews?`): lanes per role in order with busy/free, daily use against limits, and, for a planned launch, which free lanes fit and why the others don't. No new capability (it uses `agent.tools.register`).
- **Settings page:** a "Workers per day" row under each provider (a number per role it can take; "Workers per day for this role. 0 = no limit. Resets 00:00 UTC."); a "Lanes per role" card with "Propose lanes from today's caps" (implement: codex-smart x3, nvidia-free x5, at-developer-light x2, claude-haiku-5-5 x2, at-developer x2; review: codex-smart x2, claude-sonnet-5-6 x1; QA, security, plan: claude-sonnet-5-6 x1 each; models missing from the settings or without the role are skipped), loaded into the draft for you to review and Save, never applied silently; then one card per role (add, remove, reorder, model dropdown limited to models with the role) and per-model totals. "Max at once" shows the lane total instead while lanes are set. Validation: a lane's model must be listed and have the role.
- **Lanes page:** "Lanes by role" (lane number, model, provider, busy task or free), "Daily limits" (used / limit per provider and role, reset time), and "History" with 24h / 7d / 30d: stacked bars of average busy lanes per model (UTC buckets: hourly, 6-hourly, daily) against today's lane total, and tables per model, per role and role lane set, and per provider (lanes, average busy, use %, peak, launches, worker-hours, top roles). New data handler `lanes-history` (`{companyId, range}`), computed from the worker table: a worker is busy from launch until its watch fired, else until it was closed, else now. Capacity uses today's settings. Refusals are not stored, so history has none.
- Internal: `isRunning`, `workerRole`, `isImpl`, `inLane` and `STARTING_GRACE_MS` moved to `src/capacity.ts` (still re-exported from `ops.ts`). `listWorkers` takes `launchedSince` and `activeSince`.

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
