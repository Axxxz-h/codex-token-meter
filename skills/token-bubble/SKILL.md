---
name: token-bubble
description: Show a native Windows bubble with output and total token throughput for the current Codex conversation, or diagnose its launch requirements.
---

# Token Meter bubble

The enabled plugin MCP server opens one shared native Windows bubble per CODEX_HOME when Codex starts its plugin hosts. Conversation changes and parallel hosts reuse the same bubble, which follows the most recently active local Codex conversation. This reflects rollout activity, not a guaranteed foreground-tab identifier. Do not start a second bubble when this automatic window is already running.

Only use the manual launch steps below when automatic startup is disabled or failed, and the user asks to open the bubble. The bubble displays task average throughput from local Codex rollout snapshots; it does not measure per-token instantaneous generation speed.

## Launch

Resolve ../../scripts/launch-bubble.mjs relative to this SKILL.md. Use its absolute filesystem path, preserving spaces and quoting for the shell.

1. Check Windows, Node.js 22 or newer, and the Windows .NET Framework compiler. The launcher uses the installed Windows compiler on first run and requires no npm dependencies or network requests.
2. Read the current conversation identifier from CODEX_THREAD_ID. Start the bundled launcher with node <absolute-launcher-path> --thread <current-conversation-UUID>.
3. The launcher creates the native process and returns. Do not keep a terminal blocked, open a browser, inject code into Codex, or change PowerShell execution policy.
4. Report that launch was requested. If window visibility cannot be observed, do not claim to have visually verified it. Tell the user the bubble appears near the lower-right corner: drag to move, click to expand, right-click to exit.

If CODEX_THREAD_ID is missing, use a conversation UUID explicitly provided by the user. Use --latest only when the user chooses latest-session tracking; it can select a different conversation and stays pinned after startup.

Do not launch duplicate bubbles when the user is asking only for an explanation. To close a bubble, direct the user to its right-click Exit menu, or target only the exact process created for that request.

## Diagnose

Run node <absolute-launcher-path> --check --thread <current-conversation-UUID>. This creates the real WPF controls without displaying a persistent window, reads the selected local session, reports a small JSON diagnostic, and stops its own backend.

The first build writes only the plugin's dist directory. If the installed plugin cache is read-only, request access specifically to that output directory or tell the user to run the launcher outside Codex. Do not alter unrelated files, install software automatically, change security settings, or bypass permission restrictions.

If no matching rollout exists, explain that this version requires local sessions/rollout-*.jsonl records under CODEX_HOME (default ~/.codex). It cannot read cloud-only or database-only conversation storage.

## Data meaning

- 输出均速 = recorded output tokens divided by elapsed task time.
- 总均速 = recorded input plus output tokens divided by elapsed task time.
- Tool execution and waiting time are included. Cached input is not added twice.
- The local data source reports request-level usage snapshots. A one-second UI refresh does not imply one-second token measurement.
- Missing/stale data stays marked as unavailable or stale. Do not invent a live generation rate from sparse snapshots.

The backend listens only on loopback with a per-run random access parameter. Do not expose the service to the network, print that parameter publicly, or copy session contents into bug reports.
