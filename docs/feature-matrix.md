# Feature × Agent Support Matrix

This document is the **single source of truth** for which GlanceTerm
features work with which AI agents. Keep it in sync with reality —
contributors update it as part of the same PR that ships the feature
or adapter.

The **4 supported agents** tracked here are the ones recognised by
`AI_PATTERNS` in `tabby-plugin-ai-sidebar/src/tab-monitor.ts`
(process-tree detection): **Claude Code, Codex, Gemini CLI, opencode**.
Adding a new agent means editing that file **and** adding a column here.

> **Scope decision (2026-06-10):** we support exactly Claude Code, Codex,
> Gemini CLI, and opencode. `aider` and `goose` were **removed** — see
> [Dropped agents](#dropped-agents-2026-06-10).

## Legend

| Symbol | Meaning |
|---|---|
| ✅ | Implemented AND tested on a real install |
| 🧪 | Implemented but **not tested** with this specific agent — confidence comes from architectural agnosticism (or, for adapters, from following the agent's documented hook schema), not from observed behaviour |
| ❌ | Not implemented; would require writing a per-agent hook adapter (see [HACKING-glanceterm.md](../HACKING-glanceterm.md#adding-a-new-agent-adapter)). Doable — the agent has a usable hook/event mechanism, the adapter just hasn't been written |
| 🚫 | The agent's hook surface exists but **cannot express this feature** (e.g. it can observe a permission prompt but not auto-answer it). Distinct from ❌, which is "just not written yet" |
| — | Not applicable (the feature isn't agent-specific) |

## Matrix

| Feature | Claude | Codex | Gemini | opencode |
|---|---|---|---|---|
| **Detection & display** |||||
| Process-tree detection (regex in `AI_PATTERNS`) | ✅ | 🧪 | 🧪 | 🧪 |
| Tool tag on row line2 (Claude / Codex / …) | ✅ | 🧪 | 🧪 | 🧪 |
| Active model shown next to the tag | 🧪 (hook `SessionStart` slug + transcript-`message.model` fallback in UsageTracker: a `resume` SessionStart carries an empty model, so resumed/auto-resumed tabs would otherwise show no chip — the transcript fallback restores it. The hook value wins when present, so a mid-session `/model` on a still-running tab updates only after a resume) | 🧪 (hook `.model` every event incl. SessionStart — source-confirmed; so the chip shows whenever the tab has fired any event. Codex sends its first hook only with the first turn, so a resumed tab has no snapshot until then: for that window the model (and tokens) come from the rollout of the session named by the TUI argv `codex resume <id>` — newest `turn_context.model` / `token_count`, read backwards from the end; the hook value takes over once a snapshot exists) | 🧪 (no hook carries the model — `.llm_request.model` on `BeforeModel` is unsubscribed; surfaced instead from the saved-chat `messages[].model` via UsageTracker, last-wins so `/model` is tracked) | 🧪 (plugin `event.properties.info.modelID`) |
| Session token usage shown (`in: … out: …`, k/m) | 🧪 (transcript `message.usage` summed, incremental; input includes cache read/creation) | 🧪 (rollout `token_count` `total_token_usage` running total, incremental; before a resumed tab's first hook, read from the rollout its TUI argv names) | 🧪 (`~/.gemini/tmp/<hash>/chats` `message.tokens`, located by session id) | 🧪 (plugin emits `tokens_in` / `tokens_out` from `info.tokens.{input,output}`) |
| Detected tab counts toward sidebar pill totals | ✅ | 🧪 | 🧪 | 🧪 |
| **Hook adapter** |||||
| HookAdapter implementation exists | ✅ | ✅ (verified 2026-06-10, codex 0.138.0) | 🧪 (`gemini.ts`; routing source-confirmed, events untested) | 🧪 (`opencode.ts` ships a JS plugin, untested) |
| Auto-install hook into agent's settings file | ✅ | ✅ (`~/.codex/hooks.json` — installed entries fire correctly) | 🧪 (`~/.gemini/settings.json`) | 🧪 (writes `~/.config/opencode/plugins/glanceterm.ts`) |
| **Status states** |||||
| `working` state | ✅ | ✅ (UserPromptSubmit/Pre/PostToolUse — verified e2e) | 🧪 (`BeforeAgent`) | 🧪 (debounced `message.updated`/`message.part.updated`) |
| `idle` / "ready" state | ✅ | ✅ (Stop — verified e2e) | 🧪 (`AfterAgent`) | 🧪 (`session.idle`) |
| `needs_permission` state | ✅ | 🧪 (PermissionRequest — fires only in interactive codex, not `exec`; untested e2e) | ❌ deferred (`Notification`/`ToolPermission` — matcher filtering unverified) | 🧪 (`permission.asked`) |
| Agent asked the user a question — badge `? N` on the row | — (Claude's `AskUserQuestion` blocks → `needs_permission` via PermissionRequest instead) | 🧪 (`request_user_input_async`: codex keeps working, so the status is NOT changed and nothing is re-sorted or notified; a `? N` badge appears on PostToolUse — only fired once the questions are on screen — with N = `tool_input.questions` length and the question texts as hover text; cleared by the next UserPromptSubmit (the answer is sent as a user message). If the turn ends (Stop) first, codex's TUI drops the questions and the badge turns into a dim "unanswered" marker until the next prompt. ESC changes nothing (in codex it only collapses the question pane). Verified against real hook logs and rollout payloads (codex 0.179); see note) | ❌ | ❌ |
| Blocking question → `needs_permission` | ✅ (`AskUserQuestion` PermissionRequest; never auto-approved) | 🧪 (`request_user_input`: its PreToolUse → `needs_permission` until codex's next event — PostToolUse on answer, or the next tool / Stop if the call failed. Codex fires no PermissionRequest for it, so auto-approve and the relay never touch it. Source-confirmed; codex exposes the tool only behind its experimental request-user-input setting) | ❌ | ❌ |
| Status from the agent's own terminal output (no hooks, no config) | ❌ | 🧪 (OSC 7501 `state=…:app=codex` written by the codex TUI to its own pty — working / blocked (permission, question, sign-in) / done / idle / error of the thread it displays. Used when hooks cannot be routed to the tab — e.g. a plain `codex` attached to the shared server — and on top of hooks it may only raise attention. Source-confirmed against codex-rs 0.179/0.180; not yet driven end-to-end; see note) | ❌ | ❌ |
| `done` (working → idle → unfocused) | ✅ | ✅ (derives from Stop — verified e2e) | 🧪 (depends on `AfterAgent`) | 🧪 (depends on `session.idle`) |
| Subagent in-flight `· N agents` badge | ✅ (Task/Agent subagents only — Workflow-tool agents get their own chip, see note) | ❌ (side-channel is Claude-only by construction; Codex's hook payload carries no subagent id — see note) | ❌ adapter (not subscribed) | ❌ adapter (not surfaced) |
| **Auto-approve** |||||
| Shield button toggle (UI present) | ✅ | 🧪 (now active — auto-approves) | 🧪 (inert — auto-approve not possible) | 🧪 (inert — observe-only) |
| Actually responds `allow` to permission prompts | ✅ | 🧪 (Codex added it in PR #17563 — same decision JSON as Claude, source-confirmed; untested e2e) | 🚫 (`Notification` is advisory — "cannot grant permissions automatically"; `BeforeTool` can only `deny`) | ❌ (observe-only; `permission.ask` interceptor exists but unused — flaky) |
| **Background-job indicator (`· N bg`)** |||||
| Hook-anchored count (zero false positives) | ✅ | ❌ (Codex Bash bg-flag detection not implemented) | ❌ adapter | ❌ adapter |
| Heuristic ≥2 s persistence fallback | ✅ (also active) | ❌ (suppressed: `spawnsNativeHelper()` true forces `hookAuthoritative` from t=0, and no Bash bg-flag is set → count stays 0) | 🧪 | ❌ (suppressed since `ce30262a`: like Codex, `spawnsNativeHelper()`+`signalsBgJobs()` force `hookAuthoritative` from t=0 and the plugin emits no bg signal → count stays 0) |
| Shells the agent moved to the background itself (a foreground command that outran its timeout), tracked by task id | ✅ | ❌ | ❌ | ❌ |
| A stopped subagent stays counted while a background shell of its own is still running (released by the next stop that no longer lists the shell, a TaskStop, the subagent handing back its result with no shell of its own still listed, or a cap of 2 h for a shell Claude moved to the background and 3 h for one the subagent asked for; the shell badge keeps a shell past the cap while Claude still lists it as running) | ✅ | ❌ | ❌ | ❌ |
| **Notifications** |||||
| OS notification on `needs_permission` | ✅ | 🧪 (gated on PermissionRequest firing) | ❌ no needs_permission state yet | 🧪 (gated on `permission.asked`) |
| OS notification on `working → idle` | ✅ | 🧪 (gated on Stop firing) | 🧪 (gated on `AfterAgent`) | 🧪 (gated on `session.idle`) |
| Sound chime on `working → done` | ✅ | 🧪 (gated on Stop) | 🧪 (gated on `AfterAgent`) | 🧪 (gated on `session.idle`) |
| **Per-tab actions (agent-agnostic by design)** |||||
| Screenshot button | ✅ | 🧪 (generic paste adapter) | 🧪 (generic) | 🧪 (generic) |
| Split-shell button | — | — | — | — |
| Pin to top + cwd persistence | — | — | — | — |
| **Auto-resume on app restart** (per-tab recovery token) |||||
| Captures the re-runnable agent command with flags | ✅ | 🧪 | 🧪 | 🧪 |
| Replays `${command}\r` into the restored tab | ✅ | 🧪 | 🧪 | 🧪 |
| Clears the command when the user exits the agent | ✅ | 🧪 | 🧪 | 🧪 |
| Resume EXACT prior session (`--resume <id>`, sub-toggle `ai.autoResumeSession`) | ✅ (`claude --resume <id>`) | 🧪 (`codex resume <id>`, plus `--no-daemon` when codex ≥ 0.156.0; session id from hook) | ❌ (Gemini CLI has no launch-time resume-by-id flag → fresh session) | 🧪 (`opencode --session <ses_…>`; plugin now emits `session_id` — note opencode ids are `ses_<base62>`, not UUIDs) |

## Notes by agent

### Claude Code — first-class

The reference HookAdapter (`tabby-plugin-ai-sidebar/src/hook-adapters/claude.ts`).
Subscribes to `SessionStart`, `UserPromptSubmit`, `Pre/PostToolUse`,
`Stop`, `SubagentStop`, `PermissionRequest`. Settings file at
`~/.claude/settings.json`. Validated in the maintainer's daily use.
Auto-approve excludes `AskUserQuestion` (a multiple-choice question, not a
yes/no permission — "allow" would discard the user's selection); see
`hook-runtime.service.ts`.

### Codex — status detection VERIFIED; auto-approve source-confirmed

Adapter written from the [Codex hooks docs](https://developers.openai.com/codex/hooks)
(`hook-adapters/codex.ts`). Schema is nearly 1:1 with Claude — same
`hooks.json` shape, same event names, same stdin payload fields. Settings
file: `~/.codex/hooks.json`.

**Status detection — verified on a real machine 2026-06-10 (codex-cli 0.138.0).**
Ran `codex exec` with a shell-tool prompt and a test `GLANCETERM_TAB_ID`; the
installed hooks fired `SessionStart → UserPromptSubmit → PreToolUse(Bash) →
PostToolUse(Bash) → Stop`, the handler wrote a well-formed per-tab log
(`agent:"codex"`, correct `tab_id`, `tool_name:"Bash"`), giving the full
working→idle lifecycle. Note: codex's hooks require persisted TRUST
(`[hooks.state]` in config.toml — GlanceTerm's were already trusted);
`--dangerously-bypass-hook-trust` bypasses it.

**Questions to the user (added 2026-12-22, codex 0.179 source + real logs).**
Codex has two question tools, both reported to hooks under their plain names.
`request_user_input_async` returns `{"accepted":true}` at once and codex keeps
working; the questions wait in the TUI's bottom pane. An answer is sent as a
normal user message — steered into the running turn or starting a new one —
and both paths run UserPromptSubmit. At turn end (completed / interrupted /
failed) the TUI drops unanswered questions. The handler reads the count and up
to three question texts (cut at 120 bytes) from `tool_input.questions` on these
two tools only (`q_count` / `q_titles` in the log line); the watcher keys on
the event and tool name alone. Main-agent lines only: codex does not give
subagents the async tool and rejects the blocking one for them. The state is
rebuilt from the per-tab log on a window reload like the status; lines routed
through the shared daemon log from before the reload are not replayed (the
same as for the status). Known gaps:
- A user message unrelated to the question also clears the badge, and
  answering only some of several questions clears it all.
- A turn that fails or is interrupted fires no Stop, so its questions stay
  `pending` (not `unanswered`) until the next prompt. Codex 0.179 has a
  structured `Interrupt` hook, but GlanceTerm does not subscribe to it: codex
  trusts each hook entry separately (`[hooks.state]` hashes in config.toml)
  and GlanceTerm does not manage that trust, so a new entry would put a
  "new hook — review required" prompt in front of every codex user.
- A Stop hook that blocks the stop makes codex continue the same turn, but
  the questions already read `unanswered`.
- Lines of another codex session (sub-sessions send hooks under their own
  thread id, with no `agent_id`) are ignored, except that a SessionStart or
  UserPromptSubmit of another session clears the badge.
- The handler walks only the first 64 KiB of the payload (it runs inside
  codex's synchronous tool hooks); a question past that is not counted. `request_user_input` blocks the tool call (exclusively — codex runs no
other tool meanwhile) until answered, so its PreToolUse means `needs_permission`;
if codex rejects the call (wrong collaboration mode) the row reads
`needs_permission` until codex's next event. While it waits, the row label
reads "question" and the desktop and mobile notifications say codex is asking
a question, not that it needs permission. ESC still sets that row to idle (the
existing ESC rule for permission prompts) but keeps the question badge, since
ESC on that question often only closes a confirmation.

**needs_permission / auto-approve are NOT e2e-tested** and can't be via
`codex exec`: exec forces `approval: never` (it never asks), so PermissionRequest
only fires in INTERACTIVE codex — which is exactly how GlanceTerm tabs run it.
The auto-approve MECHANISM is source-confirmed (below) + unit-tested; validate
the live behaviour by running interactive `codex` in a tab with the shield on. **Auto-approve IS supported** (corrected 2026-06-10 — was
previously believed unsupported): Codex added hook-driven PermissionRequest
allow/deny in [PR #17563](https://github.com/openai/codex/pull/17563) (merged
2026-04-17) and reads the hook's stdout for that event synchronously, accepting
the byte-identical `{"hookSpecificOutput":{"hookEventName":"PermissionRequest",
"decision":{"behavior":"allow"}}}` shape GlanceTerm already emits. Verified
against codex-rs source (`hooks/src/schema.rs`, `engine/output_parser.rs`,
`core/src/tools/orchestrator.rs`). The shared handler now fires the allow path
for `AGENT=codex` too. Caveat: Codex fails CLOSED on the reserved
`updatedInput`/`updatedPermissions`/`interrupt` fields — our JSON omits them.

**Validate by**: installing Codex CLI, enabling the shield toggle, and
confirming a `Bash(...)` prompt is auto-approved (and that the grant lands in
`~/.glanceterm/auto-approve.log`).

**Shared background server (codex-cli 0.156+) — routed by session id (2026-12-21).**
An interactive `codex` attaches to one shared server per user
(`~/.codex/packages/app-server-daemon/…/codex app-server --listen unix://…`),
started by whichever terminal ran codex first. Hooks run INSIDE that server with
the environment it started with, so `GLANCETERM_TAB_ID` on every hook line names
the tab that started the server — possibly closed, possibly another tab, or none
at all for a server started outside GlanceTerm. The hook payload carries no
client field (no pid, no tty), only `session_id`. Observed: after an app restart
all 899 hook lines of an auto-resumed session went to a closed tab's log and the
tab never showed a status. Handling:

- **Auto-resume adds `--no-daemon`** (`codex resume <id> --no-daemon`, also bare
  / `fork` replays), which hosts the session in the tab's own codex process, so
  its hooks carry the tab's id again. Only our replay does this — a `codex` the
  user types is never altered. Gated on `codex --version` ≥ 0.156.0 (the first
  release whose CLI has the flag), probed through the user's interactive login
  shell (`$SHELL -ilc`) in the tab's cwd, cached per cwd for the app run. The
  probe runs in its own process group, answers when the shell exits, and is
  killed after 8 s; a timed-out / failed probe is not cached (≤3 tries per cwd).
  Unknown version → not added.
  **Not when the session is hosted elsewhere:** codex keeps a session's writer
  lock (`<CODEX_HOME>/thread-writer-locks/<id>.lock`, an exclusive `flock` held
  for as long as a process hosts the session) and a second host opens it
  read-only ("open in another app — press R"). A session started by a plain
  `codex` lives in the shared server, which outlives the TUI and the app
  restart. So before adding the flag to `codex resume <id>` the replay asks
  `lsof` whether any process has that lock file open (read-only — never takes
  the lock). Open → the flag is left off; the holder's argv is logged as
  `daemon` (the managed shared server: the TUI attaches to it, routed by rule 1
  below, auto-approve via the bound file), `app-server` (e.g. the ChatGPT app),
  `tui` (another terminal) or `exec` — for the non-server kinds codex's
  read-only view tells the user where it is open. No lock file / not open →
  flag added, but only if this `CODEX_HOME` also has the session's rollout
  (GlanceTerm reads its own env; the tab's shell may set another home).
  Anything unclear (lsof missing, a warning or error, a timeout, an existing
  lock file on Windows) → left off.
- **The handler records where a codex hook ran** in `codex_host`: `daemon` when
  the nearest codex ancestor's first non-option argv word is `app-server`,
  `inproc` for any other codex (TUI with `--no-daemon`, `codex exec`, older
  codex), empty when unknown. POSIX (`ps -o ppid= -o args=` per level, ≤4) and
  PowerShell (one `Win32_Process` query walked in memory) do the same, codex-only.
- **Lines that cannot be trusted go to `~/.glanceterm/hooks/codex-daemon.log`**:
  every `daemon` line, and every codex line with no tab id (previously dropped
  silently). The handler renames it to `.1` past 4 MiB (bounded while GlanceTerm
  is closed); readers never rename — each window's watcher follows the file by
  inode and finishes the old one from `.1`. A watcher's first read takes only the
  last 256 KiB, and lines written before the app started are never delivered.
- **Routing** (HookWatcher, structural evidence only — NO fallback to the line's
  tab id, cwd, timing or "the only codex tab"): (1) open tabs whose codex TUI argv
  is `codex resume <id>` for this session and that do not run it `--no-daemon`;
  (2) else the tab whose in-process codex (same pid) wrote a line for this
  session. Otherwise the line is held (≤10 min, ≤200 lines × ≤32 sessions) in
  case a binding appears, then dropped.
- **Permission prompts of shared-server hooks** are auto-approved / relayed only
  for a bound session: the watcher keeps `hooks/codex-bound/<session_id>` =
  `"<tab id> <expiry>"` (180 s, refreshed while bound, removed when the binding
  ends or the window closes); the handler grants / relays under that tab id and
  otherwise leaves the prompt to codex. Without it, any codex on the machine
  attached to a server a GlanceTerm tab started (Terminal.app, an IDE) was
  silently auto-approved.
- **Known limits.** A TUI attached to the shared server that switches session
  inside (`/new`, `/resume`) is not followed: the hook payload has no client
  field and the hook runs with the server's environment (checked in codex-rs
  `hooks/src/schema.rs` at rust-v0.179.0), so the new session's lines stay
  unrouted. Auto-resume now attaches more tabs this way (when the session's
  lock is held). A plain `codex` (no `resume <id>`) attached to the shared
  server gets no status in any tab, including the tab that started the server —
  the tab id cannot tell it apart from another tab's codex. `codex fork <id>`
  binds nothing: a fork runs a new session, so `<id>` names the original
  conversation. A `/new` or in-TUI resume inside a `codex resume <id>` tab is not
  followed (argv still names the old id). After a window reload (not an app
  restart) a still-running shared-server session shows nothing until its next
  hook. Not yet verified on Windows. **The status itself is no longer lost in
  these cases** — the terminal report below covers it — and the opt-in title
  item below routes the hook lines too.

**Codex status from the terminal — OSC 7501 (2026-12-25, layer 1, default).**
Since rust-v0.179 the codex TUI reports its state to the terminal it runs in:
`ESC ] 7501 ; state=<idle|working|blocked|done|error>:app=codex[:kind=permission|question|auth][:id=<dialog>] ESC \`,
and `state=clear` on exit, on `^Z` and before handing the screen to an editor
(codex-rs `tui/src/terminal_program_status.rs`, state logic
`chatwidget/status_surfaces.rs desired_program_status`). It describes the thread
the TUI DISPLAYS, is written by the TUI itself into its own pty — so it always
belongs to the tab it arrives in, whoever hosts the session — and needs no
config (only a tty). Codex writes a report only when it changes. `done` = a
turn finished and no key has been pressed since; `error` = the turn failed or
was interrupted; both become `idle` on the next key. Records with an `id` are
startup dialogs (trust folder, hook review, update) on top of the chat.
- Captured by the terminal session's OSC processor (`tabby-terminal`
  `oscProcessing.ts`, next to OSC 7 / 9;4; the sequence is consumed) and parsed
  as `key=value` fields split on `:`, unknown keys ignored, `app=codex` required
  (`codex-terminal-status.ts`). No prose is read.
- Only reports that arrived since the current codex process appeared in the
  tab count (same generation clock as the hook snapshot gate), so a crashed
  codex's last report never shows on the next one; a root `clear` drops
  everything; tab close drops it with the session.
- **Merge with hooks** (`mergeCodexTerminalStatus`): no usable hook snapshot →
  the report decides (`blocked` → `needs_permission`, with "question" /
  "sign in" wording for `kind=question` / `kind=auth`; `working` → `working`;
  `idle`/`done`/`error` → `idle`, the sidebar draws `done` from unread state as
  for hooks). With a hook snapshot, hooks win and the report may only raise
  attention: hook `needs_permission` is kept as is; report `blocked` →
  `needs_permission`, except `blocked:question` while the hook layer shows the
  async-question badge (the "unanswered questions" case stays badge-only by
  design); report `working` → `working` (hooks lag or did not follow `/new`); a
  report `idle`/`done`/`error` never lowers a hook `working` (subagents, hook
  stream). Subagent counts, the `? N` badge, model and tokens still come only
  from hooks. Everything goes through the same idle-stability gate and the
  same TabState status, so desktop notifications, the Dock badge, sort order
  and mobile-bridge messages fire once per transition as before. A
  `needs_permission` taken from the report means the prompt is on screen now
  (a prompt auto-approve resolved never reaches the screen), so its desktop
  notification is not suppressed while auto-approve is on.
- Local tabs only: an SSH tab running codex remotely has no local codex
  process, so it shows no codex status.

**Opt-in: codex thread id in the terminal title (layer 2, detection only).**
GlanceTerm never edits codex's config. If you add the `thread-id` item (alias
`session-id`) to codex's terminal title in YOUR OWN `~/.codex/config.toml`:

```toml
[tui]
terminal_title = ["activity", "thread-name", "project-name", "thread-id"]
```

(the first three are codex's defaults — keep whatever items you already have
and append `"thread-id"`), codex writes
the displayed thread's id, cut to 29 characters + `...`, into the window title.
It updates on `/new`, `/resume` and fork (not while parked in the agents
overview). GlanceTerm then:
- reads the 29-character prefix from each codex tab's title (OSC 0/2): only
  the `<29 chars>...` shape the `thread-id` item writes, and only when exactly
  one title segment has it (git-branch / directory items are cut to the same
  length, so two candidates are ambiguous and neither counts). A whole UUID is
  never taken — codex's default `thread-name` item can be one (a model-written
  title or the first prompt). The prefix is replaced when it changes, kept
  across an editor / `^Z` hand-off (codex writes a root `clear` before it and
  does not rewrite an unchanged title after it), and dropped once that codex
  is gone; a new codex in the tab only counts titles written since it
  appeared;
- strips that item and its separator from the displayed tab title — only
  while the tab runs codex (a title written in the moment before codex is
  detected is stripped on detection);
- routes shared-server hook lines by it (rule 3 next to rule 1 above: exact
  prefix match on `session_id`). A title showing another thread also overrides
  the argv rule, so after `/new` in a `codex resume <id>` tab the new thread's
  lines reach the tab and the old thread's no longer do. Several tabs showing
  the same thread all get its lines, as with rule 1 (each really shows it);
  two different sessions sharing a 29-character prefix is not a practical
  concern. Held lines are delivered as soon as the title binding appears;
- keeps the `codex-bound/<session_id>` grant file for a title-bound session
  once a hook line has shown its full id, so auto-approve / relay work for it.
  The first PermissionRequest of a brand-new thread may race that write (as
  with the in-process rule) and is then left to codex.
While the TUI shows a subagent thread, the title names that child thread but
codex's hook lines carry the ROOT thread as `session_id` (`agent_id` is the
child), so the root's lines are not routed by the title meanwhile; the status
comes from OSC 7501. A permission prompt of a title-bound session whose hook
line was muted under auto-approve (its grant file not written yet) notifies as
soon as codex reports the prompt on screen.
Without the item everything above still works except hook-level detail (model,
tokens, question badge, auto-approve) for a plain `codex` / `/new` on the
shared server — the OSC 7501 status covers the status itself.

**Subagent / monitor / bg side-channel is Claude-only (2026-06-11).** The
`liveAgentIds` / `liveMonitorTaskIds` / `pendingBgArrivals` machinery in
`hook-watcher.service.ts processEvent` keys off fields only Claude's payload
defines (`agent_id`, `spawn_agent_id`, `tool_name: Agent/Monitor/TaskStop`,
`bg`) and is now **gated on `adapter.id === 'claude'`**. Codex never populated
these in practice anyway (its documented schema has no subagent id, and the
bg-flag is only set for `tool_name === 'Bash'`, which Codex's shell tool isn't),
so the gate loses no Codex functionality — it removes a latent misfire (a
field-name collision could have pinned a Codex row to a phantom
`working · N agents` with no decrement path, since Codex subscribes to neither
`StopFailure` nor `SessionEnd`). The Codex `SubagentStop` subscription is inert
dead weight as a result. When Codex's real subagent/bg signal is verified e2e,
promote the gate to a per-adapter capability flag.

**The `· N agents` badge counts `Task`/`Agent` subagents only — NOT
Workflow-tool agents (known, by-design limitation).** The badge is driven by
two authoritative add signals — `PostToolUse(Agent/Task).spawn_agent_id` (a
fresh spawn) and `PostToolUse(SendMessage).resumed_agent_id` (a dormant
background subagent woken by a message; the handler sets it from
`tool_input.to` only when the **tool result** — scoped to `tool_response`, NOT
the main-agent-controlled `tool_input.message` — confirms "resumed from
transcript in the background", never on "Message queued") — paired with
`SubagentStop`/
`StopFailure` (remove). A **foreground** agent (e.g. `web-fetch`) is not counted:
its `PostToolUse(Agent)` arrives with status `completed`, after it has finished,
and Claude fires no `SubagentStop` for it, so the handler leaves
`spawn_agent_id` empty (2026-12-14). The resume add is deliberately tombstone-exempt (a
resume is a distinct explicit signal, not the ~2 s-late `PostToolUse(Agent)`
echo the tombstone guards). Without the resume signal a re-messaged background
subagent ran invisibly: real traces showed one `spawn_agent_id` but 4–8
`SubagentStop`s for the same id as it was re-woken across a session, so the row
read "ready" while it worked. Agents spawned by the
harness **`Workflow` tool** (the `agent()` calls inside a workflow script, the
ones `/workflows` shows as `N/M agents done`) run **out-of-band in the workflow
runtime**, not as Task subagents of the tab's Claude session, and are tracked
**separately** — see the workflow chip below. They never appear in this badge.

**Workflow chip `workflow N · 24m` (Claude only).** Re-measured 2026-08-02 across
five real runs (72 agents): workflow agents emit **zero `spawn_agent_id`**, so the
authoritative-spawn `· N agents` path is structurally blind to them. But — unlike
the 2026-06-17 note this supersedes — each one DOES emit its own in-flight
`Pre/PostToolUse` events carrying a top-level `agent_id`, plus one terminal
`SubagentStop`. Those in-flight events are what the chip counts, added passively
and only while a run is live, excluded from `liveAgentIds` so an ordinary
subagent is not double-counted, tombstone-guarded (26% of workflow agents emit a
trailing tool event AFTER their stop), and staleness-bounded. The row is held at
`working` for the run, which is the point: workflow agents run out-of-band, so
the parent agent's turn ENDS and the row previously read **idle for the whole
run** (measured: 29 minutes).

**No `N/M`.** The stream carries no total — a workflow script picks its own agent
count at runtime (loops, budget scaling), and neither the `Workflow` tool's
events nor the transcript expose it. The chip shows live agents and elapsed only.
The harness-internal workflow journal under
`~/.claude/projects/<proj>/<session>/workflows/` does hold the real `N/M`, but it
is uncontracted and version-fragile; deliberately NOT read.

**KNOWN LIMITATION — the chip can drop out mid-run.** Liveness is inferred from
agent events, and a workflow can go silent far longer than any window we could
justify: one captured 65-minute run had a **2274 s (38 min)** stretch with zero
agent events, because the agents working through it were of the kind that emit
only a terminal `SubagentStop` and nothing in flight (4 of 72). During such a
stretch the hook stream carries no signal at all, so the chip disappears and the
row reverts to `idle` until the next agent event. Replaying the five captured
runs gives chip uptime of 100% / 99.6% / 99.4% on three of them and materially
less on the two with long silent stretches. Widening the window to cover them
would mean an equally long phantom chip and delayed "ready" notification after
every run — a worse trade. This is a limit of the event source.

### Gemini CLI — adapter shipped (`gemini.ts`), UNTESTED

Re-researched 2026-06-10. **Gemini CLI has a first-class shell-command hook
system** (shipped v0.26.0, 2026-01-28; current ≈ v0.42.0). Config lives in
`~/.gemini/settings.json` under a top-level `hooks` object, schema ≈ Claude's.
This **supersedes** the older note that Gemini had no usable idle / permission
signal. `hook-adapters/gemini.ts` subscribes to:

| GlanceTerm status | Gemini hook event |
|---|---|
| `working` | `BeforeAgent` (+ `BeforeTool`/`AfterTool` reaffirm) |
| `idle` | `AfterAgent` (model finished its final response for the turn) |
| (open / cleanup) | `SessionStart` → idle, `SessionEnd` → no_ai |

**Per-tab routing — source-confirmed.** `gemini.ts` appends
`"$GLANCETERM_TAB_ID"` to the installed hook command. Verified against
gemini-cli source (`packages/core/src/hooks/hookRunner.ts`, commit 1d2adf7):
Gemini runs each hook via `spawn('bash', ['-c', command])` with the FULL
inherited `process.env` by default — env "sanitization" is opt-in
(`enableEnvironmentVariableRedaction`, default false) and even when on keeps a
non-secret name like `GLANCETERM_TAB_ID` (only GitHub-Actions strict mode
strips it). So bash expands `"$GLANCETERM_TAB_ID"` to its value, and the var is
also directly present in the hook env (the handler's normal env read works
too). The handler (`hook-runtime.service.ts`) reads the arg only when its own
env lacks the var and discards an unexpanded literal. What's left to confirm on
a real install is purely that the events fire — watch
`~/.glanceterm/hooks/<tab-id>.log` after running `gemini` in a tab.

**needs_permission deferred:** Gemini surfaces tool-approval via `Notification`
+ `notification_type == "ToolPermission"`, but it's unconfirmed whether the
settings `matcher` filters `Notification` by type — subscribing without a
working filter would map every notification to needs_permission. Add once
validated. **Auto-approve is not possible** (the event is advisory; `BeforeTool`
only supports `deny`).

**Abnormal-turn-end gap (known, 2026-06-11):** `AfterAgent → idle` is Gemini's
ONLY release from `working`. There is no `StopFailure`/interrupt-equivalent
event subscribed, and Gemini's stdin payload carries no `transcript_path`, so
the slow-path transcript interrupt probe (`maybeProbeTranscriptInterrupt`)
can't recover it either (it early-returns on the null path). Keyboard ESC is
still covered agent-agnostically (`EscInterruptService → forceIdle`), but a
NON-keyboard abnormal end (internal error / timeout that skips `AfterAgent`)
leaves the row stuck `working` until the next `BeforeAgent`/`SessionEnd`. Add a
Gemini terminal/abnormal-end event once one is identified upstream.
Docs: https://geminicli.com/docs/hooks/ and
https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md

### opencode — adapter shipped (`opencode.ts` + plugin), UNTESTED

Re-researched 2026-06-10. opencode has **no config-file shell-hook** (the Claude
`settings.json` model doesn't apply), so `opencode.ts`'s `installHooks` ships a
JS PLUGIN to `~/.config/opencode/plugins/glanceterm.ts` instead. The plugin runs
IN opencode's Bun process, so — unlike Gemini — there's no env problem: it reads
`process.env.GLANCETERM_TAB_ID` directly and appends watcher-compatible NDJSON to
`~/.glanceterm/hooks/<tab-id>.log`. The plugin debounces the per-chunk
`message.part.updated` stream into a single `working` edge held until
`session.idle`.

Status mapping (plugin `event.type` → emitted log event → TabStatus):
`message.updated`/`message.part.updated` → `working`; `session.idle` → `idle`;
`permission.asked` → `needs_permission`, `permission.replied` → back to working.

Confirmed against opencode source (sst/opencode v1.17.0, commit 97e713e): the
plugin dir glob is `{plugin,plugins}/*.{ts,js}` (BOTH singular and plural load —
we install to `plugins/`); a named export returning `{ event }` is the right
contract; `session.idle`/`permission.asked`/`permission.replied`/`message(.part)
.updated` all fire, `session.idle` on turn-end; and the default `opencode` TUI is
one process per invocation (so `process.env` routing is per-tab).

**Validation points** (untested end-to-end): (1) the events actually fire in
practice as the source suggests; (2) `session.idle` is marked deprecated upstream
(alias of `session.status`/idle) but still fires — revisit if a future opencode
drops it; (3) a shared `opencode serve` daemon (non-default) would collapse tabs
onto one env. Auto-approve is observe-only (the `permission.ask` interceptor is
unused). `tool.execute.before` is a hook key (not a bus event) so it's omitted.
Docs: https://opencode.ai/docs/plugins/ and https://opencode.ai/docs/server/

## Platform support (macOS / Linux / Windows)

Since v0.1.2 GlanceTerm **builds, launch-smoke-tests (the app must come up headless
in CI), and ships installers for all three platforms** — so the app is proven to
*launch* on Linux and Windows. The per-feature matrix above is still **macOS**:
that's where each capability is validated against a real agent in daily use. This
section is the platform dimension — which OS code paths *exist + launch* vs which
have had their **feature** exercised. Legend: ✅ tested · 🧪 implemented + launches,
feature not yet driven on that OS · ❌ not implemented.

| Capability | macOS | Linux | Windows | Platform-specific implementation |
|---|---|---|---|---|
| Base terminal (Tabby) | ✅ | ✅ | ✅ | Upstream Tabby ships all three; low risk |
| Process-tree detection (agent / shell·bg / monitor counts) | ✅ | 🧪 | 🧪 | linux: `/proc/<pid>/stat`; win32: PowerShell `Get-CimInstance` (`tab-monitor.ts`) |
| `GLANCETERM_TAB_ID` read-back (tab ↔ process match) | ✅ | 🧪 | 🧪 | linux: `/proc/<pid>/environ`; win32: PowerShell env query |
| Hook install into agent settings | ✅ | 🧪 | 🧪 | path resolution is cross-platform; win32 installs a `powershell.exe …` invocation |
| **Hook handler exec + status tracking** | ✅ | 🧪 (`HANDLER_SH`) | 🧪 (`HANDLER_PS1`) | **highest risk** — the PowerShell handler (`hook-runtime.service.ts`) is complex (JSON parse, env, timers) and has never run |
| Auto-approve permission prompts | ✅ | 🧪 | 🧪 | rides the same hook handler; inherits its risk |
| Screenshot → paste | ✅ | 🧪 | 🧪 | Electron `desktopCapturer` is cross-platform; mac-only permission preflight; clipboard/paste quoting differs per OS (`image-paste-hook.service.ts`) |
| Split shell | ✅ | 🧪 | 🧪 | Tabby profile-based; low-medium risk |

### Test-first order when validating a new platform

Implemented-but-unrun code reliably has bugs. Test in descending risk:

1. **Windows hook handler (`HANDLER_PS1`)** — PowerShell 5.1 quoting / JSON /
   env quirks; most likely to break.
2. **Windows process detection** — PowerShell cold-start, WQL client-side filter.
3. **Linux `/proc` parsing** — `stat` / `environ` edge cases.
4. **Screenshot clipboard/paste** — per-OS quoting in the paste path.

### How to flip a cell 🧪 → ✅

CI already builds + launch-smoke-tests every platform on each release (see
`.github/workflows/release.yml`). To flip a feature cell: **run the app on that OS**
(grab the installer from a [release](../../releases/latest), or a VM/Docker),
exercise the capability against a real agent, then update the cell here with a
one-line note of what was observed. The app is proven to *launch* everywhere; these
🧪 cells are about whether each *feature* actually works there.

## Terminal behaviour that applies to every agent

- **Tab and Dock progress bars.** Programs report progress with the
  standard OSC 9;4 sequence (`ESC ] 9 ; 4 ; <state> ; <percent> BEL`); it
  stays until the program clears it. Guessing progress from any `NN%` in the
  output (`terminal.detectProgress`, Settings → Terminal → *Detect progress
  from output*) is **off by default** in GlanceTerm: agent status lines such as
  "45% context left" made the bars flicker.
- **Title spinners.** A spinner at the start of a terminal title (Codex's
  Braille frames, Claude Code's `·✢✳✶✻✽`) is left out of the window title and
  Touch Bar labels, and those are rate-limited, so an agent's spinner can't
  keep the main process busy.

## Dropped agents (2026-06-10)

`aider` and `goose` were removed from `AI_PATTERNS` and this matrix.

- **aider** — no usable lifecycle hook system. Its only signal is
  `--notifications-command`, a single "now waiting for input" edge with no
  payload and **no turn-start event**, so hooks alone cannot keep a
  working/idle badge truthful (and `needs_permission` is unobservable
  off-TUI). Reaching qualified behaviour would require a bespoke
  input-submission detector — out of scope. Revisit if aider grows real
  hooks (feature request [#2045](https://github.com/Aider-AI/aider/issues/2045)
  was closed stale).
- **goose** — goose *did* ship Open-Plugins shell hooks (~v1.35.0, ~May 2026)
  that could yield working/idle, but goose is out of the supported set for
  now. If we re-add it, verify the hooks contract against the canonical
  `github.com/block/goose` repo first (the mid-2026 research turned up some
  non-canonical mirror URLs).

If either is re-added: restore its `AI_PATTERNS` entry + `AiTool` union
member, add the column back here, and (for qualified behaviour) ship an
adapter — don't ship detection-only, which shows a permanently-"working"
row.

## Test coverage

**Claude** (full) and **Codex** (status / working→idle lifecycle, 2026-06-10,
codex-cli 0.138.0) have been driven end-to-end on macOS. Codex needs_permission
+ auto-approve and ALL of Gemini/opencode remain 🧪 (architecturally expected /
source-confirmed but not observed live). Don't claim "supports Gemini/opencode"
in marketing material until at least process-detection + status events have
been validated for the specific agent.

## Update protocol

This is the **single source of truth** for which features work with which
agents. Memory snapshots, README claims, and marketing descriptions all defer
to this table.

**You MUST update this file in the same PR as any of the following:**

- A new `HookAdapter` lands → flip ❌ → 🧪 (if untested) or ✅ (if tested) for
  the relevant rows; mark adjacent state rows accordingly.
- A new feature is added → add a new row; populate per-agent status.
- An agent is added to / removed from `AI_PATTERNS` → add / remove its column
  (start every new cell as ❌ for hook-dependent rows and 🧪 for
  agent-agnostic ones).
- A 🧪 cell gets manually verified on a real machine → flip to ✅ and add a
  one-line "verified by X on YYYY-MM-DD with ToolName vX.Y.Z" note in the
  agent's section.
- An architectural assumption changes → re-evaluate every 🚫 entry.

**Where to find the truth for each cell:**

- Adapter status: `tabby-plugin-ai-sidebar/src/hook-adapters/*.ts` and `registry.ts`
- Agent list: `tabby-plugin-ai-sidebar/src/tab-monitor.ts` `AI_PATTERNS`
- Handler-script behaviour: `tabby-plugin-ai-sidebar/src/hook-runtime.service.ts`
- Feature toggles: `tabby-plugin-ai-sidebar/src/ai-config-provider.ts`
- Auto-resume behaviour: `tabby-plugin-ai-sidebar/src/auto-resume.service.ts`
- Status state mapping: each adapter's `mapEventToStatus()` method

**Why this file lives in the repo, not in a wiki:**

It's version-controlled alongside the code it describes, so the table state
for any commit is recoverable via `git show`. Wikis drift; this doesn't.
