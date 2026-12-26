# Changelog

## 0.1.0

- Agent tools `orca_watch_add`, `orca_watch_list`, `orca_watch_remove`.
- `poll` job (every minute): one `orca agent list --json` per tick, comment plus explicit wake-up when a worker finishes, needs attention, closes or the watch expires.
- Watches in a plugin database namespace; instance settings for the CLI path, HOME, debounce, expiry and failure alert.
