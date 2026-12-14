# Codex Token Meter Prototype Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Build a local-only Node.js prototype that reads Codex rollout token events and shows task average throughput in a browser panel that can be opened inside Codex.

**Architecture:** A small Node server tails the newest local rollout JSONL file, normalizes `token_count` and task lifecycle events, and broadcasts snapshots over Server-Sent Events. A pure metrics module calculates output and total tokens per second from monotonic event timestamps. A static panel renders the snapshot and clearly distinguishes request-level updates from unavailable per-token streaming.

**Tech Stack:** Node.js 22 built-ins, ES modules, `node:test`, HTML/CSS/vanilla JavaScript, Server-Sent Events.

**Spec:** `docs/superpowers/specs/2026-12-14-codex-token-meter-design.md`

## Global Constraints

- The service listens only on `127.0.0.1`.
- The service reads identifiers, lifecycle fields, timestamps, and token counts only; it does not expose prompts or response text.
- Cached input tokens are not added to input tokens a second time.
- Per-token output speed is shown as unavailable unless continuous token deltas are present.
- Duplicate, stale, reset, and unrelated-task events cannot create negative deltas or double-count totals.
- The panel must label data freshness and request-level sampling limitations.

---

### Task 1: Metrics contract

**Files:**
- Create: `test/metrics.test.mjs`
- Create: `src/metrics.mjs`

**Interfaces:**
- Consumes: normalized snapshots `{ taskId, status, atMs, inputTokens, outputTokens, hasContinuousOutput }`.
- Produces: `createMetricsState()` and `applySnapshot(state, snapshot)` returning `{ state, view }` where `view` contains `status`, `inputTokens`, `outputTokens`, `totalTokens`, `averageTotalTokensPerSecond`, `outputTokensPerSecond`, `outputRateAvailable`, and `stale`.

- [x] Write tests for normal cumulative updates, duplicate counts, counter resets, task changes, zero elapsed time, and unavailable continuous output.
- [x] Run `node --test test/metrics.test.mjs` and verify the missing module failure.
- [x] Implement monotonic, task-scoped metrics with a five-second output window and safe reset behavior.
- [x] Run the focused test and the full test command; both must pass.

### Task 2: Rollout reader

**Files:**
- Create: `test/rollout-reader.test.mjs`
- Create: `src/rollout-reader.mjs`

**Interfaces:**
- Consumes: a rollout JSONL path and complete `event_msg` records.
- Produces: `findLatestRollout(sessionsDir)`, `readRollout(path)`, and `normalizeEvent(record)`.

- [x] Write tests using a temporary JSONL fixture containing lifecycle and token events, malformed lines, duplicate counts, and unrelated task events.
- [x] Run the focused test and verify it fails before implementation.
- [x] Implement newest-file discovery, line parsing, event normalization, and a watcher-friendly offset reader without returning prompt or response text.
- [x] Run focused and full tests.

### Task 3: Local server and panel

**Files:**
- Create: `test/server.test.mjs`
- Create: `src/server.mjs`
- Create: `public/index.html`
- Create: `public/app.js`
- Create: `public/styles.css`
- Create: `package.json`

**Interfaces:**
- Consumes: `CODEX_HOME` or `~/.codex`, optional `--sessions-dir`, and normalized reader output.
- Produces: `GET /` panel, `GET /api/state` JSON snapshot, and `GET /events` SSE stream.

- [x] Write tests for loopback HTTP responses, JSON state shape, and SSE content type.
- [x] Run focused tests and verify the missing server failure.
- [x] Implement loopback server, static asset serving, polling of the selected rollout every 500 ms (pinned after startup), and cleanup on close.
- [x] Render status, output tokens/s, total tokens/s, cumulative counts, update time, and clear “request-level updates / per-token unavailable” copy.
- [x] Run all tests and start the server once for a smoke test.

### Task 4: Documentation and validation

**Files:**
- Modify: `README.md`
- Modify: `.gitignore`
- Create: `scripts/start.ps1`

- [x] Document installation-free startup, local-only data handling, supported Codex log format, and the current limitation.
- [x] Add generated runtime files to ignore rules and keep the project free of session contents.
- [x] Run `node --test`, launch the server, fetch `/api/state`, and verify the printed URL serves the panel over HTTP.
- [x] Update the README checklist with verified and unverified capabilities.


## Execution notes
Implemented in the dedicated local project on feat/local-prototype. The user will run and push the code. CLI entrypoint: src/cli.mjs. Private state endpoints use a random per-process local access token. Latest-session selection is pinned at startup; CODEX_THREAD_ID or --thread pins the intended conversation.
Verification: 23 automated tests passed; syntax checks passed; a real current-thread smoke test matched CODEX_THREAD_ID, returned real nonzero input/output counters and HTTP 200. No conversation text was exported. A duplicate-completion regression was reproduced and fixed. Codex internal preview rendering and installable plugin packaging remain unverified.
