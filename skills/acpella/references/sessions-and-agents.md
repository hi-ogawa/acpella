# Sessions And Agents

Use this reference for everyday command-driven workflows around session context and ACP agent selection.

## What a session means

Each chat or thread is associated with an acpella session name. That session name maps to an ACP agent session so acpella can reconnect later.

In practice, session commands are for:

- starting fresh context
- attaching an older agent session
- closing a mapping you no longer want
- controlling automatic renewal for a conversation

Run session lifecycle commands from the Telegram, Discord, or REPL conversation whose context you mean to control. Do not use `acpella exec` for `/session new` or `/session close` without `--target`. Use `acpella exec /session list` and `acpella exec '/session info --target <sessionName>'` to discover existing session names. Use targeted commands through `exec` only when intentionally administering a known acpella session mapping.

`/session list` is a local acpella state view. It reads `.acpella/state.json` only; it does not connect to ACP backends, verify mapped backend sessions, or discover unmapped backend sessions.

## Session commands

Use:

- `/session info [--target <sessionName>]`
- `/session list`
- `/session new [--target <sessionName>] [agent|agent:sessionId] [-- <prompt...>]`
- `/session close [--target <sessionName>]`
- `/session config [--target sessionName] [verbose=off|tool|thinking|all] [renew=off|daily|daily:N]`

Common cases:

- after changing `.acpella/AGENTS.md`, run `/session new`
- if you want a clean start in the current conversation, run `/session new`
- use `/session new --target <sessionName>` to reset another existing acpella session so its next prompt starts a fresh ACP session
- use `/session new <agent>` to switch to another configured agent, which starts a fresh ACP session on the next prompt
- use `/session new <agent:sessionId>` to recover an existing backend agent session when needed
- use `/session new [agent] -- <prompt>` to start fresh and run `<prompt>` as the first turn in one message
- use `/session info [--target <sessionName>]` to inspect the selected agent, agent session id, update time, verbose setting, renewal policy, and context usage
- use `/session list` to see all mapped acpella sessions without probing backend agents
- use `/session config` to show or update per-session settings (`verbose`, `renew`) in one place
- use `/session config verbose=off|tool|thinking|all` to control internal progress output for a session
- use `/session config renew=off|daily|daily:<hour>` to change whether a session renews automatically

`/session list` should show acpella session names, their selected agent, mapped agent session id when present, update time, renewal policy, and cached context usage when available.

`/session close` removes the current acpella session mapping. `--target <sessionName>` removes exactly that named mapping. Closing an acpella session does not close its backend agent session.

### `/session config` examples

```text
/session config
/session config verbose=thinking renew=daily
/session config --target tg--1003825149970-3433 verbose=tool
/session config renew=daily:6
/session config renew=off
```

No arguments shows the current session's config. One or more `key=value` pairs update the specified fields atomically. Use `--target <sessionName>` to target a different session. Use `renew=off` to disable automatic renewal.

Supported keys: `renew` (`off|daily|daily:N`) and `verbose` (`off|tool|thinking|all`).

### Targeted `/session new` examples

```text
/session new --target tg--1003825149970-3433
/session new --target tg--1003825149970-3433 opencode
/session new --target tg--1003825149970-3433 opencode:session-id
```

The target acpella session must already exist. An agent name clears the associated agent session id, and the next prompt starts a new backend session with that agent. An explicitly qualified `agent:sessionId` loads and attaches that backend session; this is mainly useful for recovery or debugging.

### `/session new` with a first prompt

```text
/session new -- <prompt>
/session new claude -- <prompt>
```

Text after the first `--` is taken verbatim as a prompt for the fresh session. It is queued through the session's normal prompt queue after the reset, so it runs as the new session's first turn. A prompt cannot be combined with `--target`. To prompt another session, use a channel-specific command such as `/discord send-message`.

### Session renewal

By default, sessions do not auto-renew. When daily renewal is enabled, acpella checks the boundary immediately before the next live or cron prompt for that acpella session name. acpella does not create fresh ACP sessions on a background timer, and inactive conversations are not touched.

Examples:

```text
/session config renew=off
/session config renew=daily
/session config renew=daily:6
```

`daily` means daily at 04:00 in the acpella service timezone. `daily:6` means daily at 06:00. `off` disables automatic renewal. Use `/session info` to confirm the effective policy.

## Agent commands

Use:

- `/agent list`
- `/agent sessions [agent]`
- `/agent close-session <agent:sessionId>`
- `/agent new <name> <command...>`
- `/agent config <name> [key=value ...]`
- `/agent remove <name>`
- `/agent default [name]`

`/agent new` on an existing name replaces only its command and keeps its other settings, such as saved config options, so it is also the way to change an agent's command. The reply says `Updated agent command: <name>` in that case. The new command applies from the next turn, including in existing sessions.

Use `/agent config <name> [key=value ...]` to attach ACP session `configOptions` (applied via `session/set_config_option` after `session/new` and `session/load`, with `model` applied first). Pass `key=` to unset an option, or pass no `key=value` pairs to inspect saved options without spawning the agent. `/agent list` displays saved options under agents that have them.

```bash
acpella exec '/agent new agy-med agy acp --disable-telemetry --dangerously-skip-permissions'
acpella exec '/agent config agy-med model=gemini-4-neon thought_level=medium'
```

Use `/agent sessions [agent]` only when a human operator explicitly wants backend ACP session discovery. It may start or connect to configured agent processes and should report backend failures as diagnostics. Agents should not use it for routine administration or session selection; prefer `/session list` and `/session info --target <sessionName>` unless the user specifically asks to inspect backend agent sessions.

`/agent close-session <agent:sessionId>` explicitly asks the backend to close an agent session. It requires a qualified agent session id and refuses while any acpella session mappings still reference it. It never removes acpella session mappings.

Typical flow:

```bash
acpella exec /agent new codex npx -y @agentclientprotocol/codex-acp
acpella exec /agent default codex
```

That registers a real ACP agent and makes it the default for future sessions.

If removal reports referencing sessions, inspect and remove stale mappings before retrying:

```bash
acpella exec '/session info --target <sessionName>'
acpella exec '/session close --target <sessionName>'
acpella exec '/agent remove <name>'
```

## Agent-specific setup

Load only the backend reference needed for the agent being configured:

- **Codex ACP**: read [agents/codex.md](agents/codex.md).
- **Claude Agent ACP**: read [agents/claude.md](agents/claude.md).
- **OpenCode ACP**: read [agents/opencode.md](agents/opencode.md).

Use these references for backend-specific command paths, model flags, and configuration overrides. Keep the generic `/agent` and `/session` mental model in this file.

## Session vs agent choice

Think of it this way:

- `/agent ...` manages what backends are available
- `/session ...` manages which conversation context you are attached to

## If things look wrong

If the wrong agent or session appears to be active, continue with [troubleshooting.md](troubleshooting.md).
