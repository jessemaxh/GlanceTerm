/**
 * Codex command-line helpers shared by TabMonitor (which tab is running which
 * resumed session), AutoResumeService (when to add `--no-daemon`) and their
 * tests. Everything here reads argv WORDS and version numbers — never prompt
 * text or other prose.
 *
 * Background (codex-cli 0.156+): an interactive `codex` attaches to a shared
 * background server (`codex app-server --listen unix://…`, started once by
 * whichever terminal ran codex first). Hooks run inside that server with the
 * environment it was started with, so GLANCETERM_TAB_ID on every hook line
 * names the tab that STARTED the server, not the tab the session is shown in.
 * `--no-daemon` makes the TUI host its session in-process, so its hooks carry
 * the tab's own environment again.
 */

/** Shared log (in ~/.glanceterm/hooks) for codex hook lines whose `tab_id`
 *  cannot be trusted: run by codex's shared background server, or with no tab
 *  id at all. HookWatcher routes it line by line by session id. */
export const SHARED_CODEX_LOG = 'codex-daemon.log'
/** The hook handler renames the shared log to `<name>.1` (replacing the
 *  previous one) once it is past this size, so it stays bounded on disk even
 *  while GlanceTerm is closed. Readers never rename; they follow by inode. */
export const SHARED_CODEX_LOG_MAX_BYTES = 4 * 1024 * 1024
/** Dir (in ~/.glanceterm/hooks) of `<session_id>` files, each holding
 *  "<tab id> <expiry epoch s>", for codex sessions bound to an open tab. The
 *  handler auto-approves / relays a shared-server PermissionRequest only for a
 *  session listed here. */
export const CODEX_BOUND_DIR = 'codex-bound'
/** Session ids usable as a file name in {@link CODEX_BOUND_DIR}. */
export const CODEX_SESSION_FILE_RE = /^[A-Za-z0-9_-]{1,128}$/

/** Codex root / session options that take a value as the NEXT argv word.
 *  Needed to find the subcommand word: in `codex -c k=v resume <id>` the
 *  `k=v` must not be read as the subcommand. Source: codex-rs `tui/src/cli.rs`
 *  and `utils/cli/src` at rust-v0.179.0. An option missing here can only make
 *  the parse fail closed (no subcommand recognised → no binding / no flag). */
export const CODEX_VALUE_OPTIONS: ReadonlySet<string> = new Set([
    '-c', '--config',
    '-m', '--model',
    '-p', '--profile',
    '-s', '--sandbox',
    '-a', '--ask-for-approval',
    '-C', '--cd',
    '-i', '--image',
    '--add-dir',
    '--local-provider',
    '--env',
    '--remote',
    '--remote-auth-token-env',
])

export const CODEX_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Executable names that are codex itself (native binary, npm launcher, Windows shims). */
function isCodexExecutable (word: string): boolean {
    const base = (word.split(/[\\/]/).pop() ?? '').toLowerCase()
    return base === 'codex' || base === 'codex.js' || base === 'codex.exe' || base === 'codex.cmd'
}

/**
 * The argv words after the codex executable, or null when the command line is
 * not a codex invocation. Accepts the native binary directly
 * (`/…/codex resume <id>`) and the npm launcher run by node
 * (`node /…/bin/codex.js resume <id>`): the codex word must be argv[0], or
 * argv[1] after a `node` interpreter.
 */
export function codexArgsOf (commandLine: string | null | undefined): string[] | null {
    if (!commandLine) {
        return null
    }
    const words = commandLine.trim().split(/\s+/).filter(Boolean)
    if (!words.length) {
        return null
    }
    if (isCodexExecutable(words[0])) {
        return words.slice(1)
    }
    const interp = (words[0].split(/[\\/]/).pop() ?? '').toLowerCase()
    if ((interp === 'node' || interp === 'node.exe') && words.length > 1 && isCodexExecutable(words[1])) {
        return words.slice(2)
    }
    return null
}

/** Index of the first positional word in `args` (skipping options and the
 *  values of {@link CODEX_VALUE_OPTIONS}), or -1. Stops at `--`. */
function firstPositional (args: string[], from = 0): number {
    for (let i = from; i < args.length; i++) {
        const w = args[i]
        if (w === '--') {
            return -1
        }
        if (CODEX_VALUE_OPTIONS.has(w)) {
            i++
            continue
        }
        if (w.startsWith('-')) {
            continue
        }
        return i
    }
    return -1
}

/** The subcommand word of codex argv words (after the executable), or null
 *  for a bare `codex` / unparsable line. Skips root options and their values. */
export function codexSubcommand (args: string[]): string | null {
    const i = firstPositional(args)
    return i < 0 ? null : args[i]
}

/**
 * The session id a codex TUI was started on, from its argv: `codex resume <id>`
 * (options may sit before or after the subcommand). Null for a fresh `codex`,
 * `resume --last`, the picker, any other subcommand, or an id that is not
 * session-id shaped.
 *
 * `codex fork <id>` deliberately returns null: a fork runs a NEW session (new
 * thread id) copied from <id>, so <id> is not the session the tab shows —
 * binding it would send the ORIGINAL conversation's lines (possibly live in
 * another tab) to the fork's tab. A fork tab is treated like a fresh `codex`.
 */
export function codexArgvSessionId (commandLine: string | null | undefined): string | null {
    const args = codexArgsOf(commandLine)
    if (!args) {
        return null
    }
    const sub = firstPositional(args)
    if (sub < 0 || args[sub] !== 'resume') {
        return null
    }
    const idAt = firstPositional(args, sub + 1)
    if (idAt < 0) {
        return null
    }
    return CODEX_SESSION_ID_RE.test(args[idAt]) ? args[idAt] : null
}

/** First codex version that accepts `--no-daemon` on the root command and on
 *  `resume` / `fork`: rust-v0.156.0 (absent from tui/src/cli.rs in 0.155.0,
 *  present in 0.156.0; cli/src/main.rs there has the
 *  `resume_and_fork_preserve_no_daemon` test). */
export const CODEX_NO_DAEMON_MIN_VERSION: readonly [number, number, number] = [0, 156, 0]

export interface CodexVersion { major: number, minor: number, patch: number, prerelease: string }

/** Parse `codex --version` output (`codex-cli 0.179.0`). The version must be a
 *  whole line of its own, so shell start-up noise around it is ignored. */
export function parseCodexVersion (stdout: string | null | undefined): CodexVersion | null {
    if (!stdout) {
        return null
    }
    const m = /^codex-cli (\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/m.exec(stdout)
    if (!m) {
        return null
    }
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] ?? '' }
}

/** Whether a codex command line carries `--no-daemon` as an argv word (its
 *  sessions are hosted in-process, so their hooks carry the tab's env). */
export function codexArgvHasNoDaemon (commandLine: string | null | undefined): boolean {
    const args = codexArgsOf(commandLine)
    return !!args && args.includes('--no-daemon')
}

/** Whether this codex version knows `--no-daemon`. Unknown version → false.
 *  A pre-release of the threshold itself (0.156.0-alpha.1) sorts before it
 *  under semver, so it counts as too old. */
export function codexSupportsNoDaemon (v: CodexVersion | null): boolean {
    if (!v) {
        return false
    }
    const [maj, min, pat] = CODEX_NO_DAEMON_MIN_VERSION
    if (v.major !== maj) {
        return v.major > maj
    }
    if (v.minor !== min) {
        return v.minor > min
    }
    if (v.patch !== pat) {
        return v.patch > pat
    }
    return v.prerelease === ''
}

/**
 * Whether `--no-daemon` may be appended to this command line: a bare/root
 * codex TUI or `resume` / `fork` (the only commands that accept it), not
 * already carrying it, and not using `--remote` (rejected together) or `--`.
 */
export function canAddNoDaemon (command: string): boolean {
    const words = command.trim().split(/\s+/).filter(Boolean)
    if (words[0] !== 'codex') {
        return false
    }
    const args = words.slice(1)
    if (args.includes('--no-daemon') || args.includes('--') || args.some(w => w === '--remote' || w.startsWith('--remote='))) {
        return false
    }
    const sub = firstPositional(args)
    return sub < 0 || args[sub] === 'resume' || args[sub] === 'fork'
}

/** `command` with `--no-daemon` appended when {@link canAddNoDaemon} and the
 *  installed codex supports it; otherwise unchanged. */
export function withCodexNoDaemon (command: string, supported: boolean): string {
    return supported && canAddNoDaemon(command) ? `${command.trim()} --no-daemon` : command
}
