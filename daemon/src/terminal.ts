import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Subprocess } from 'bun'
import * as p from './params.ts'
import { MethodError, type Rpc } from './rpc.ts'

/*
 * Interactive shells, each in its own PTY (Bun's built-in, no native add-on).
 * Output goes to core as `terminal.data` events, keystrokes come back as
 * `terminal.input` notifications. A shell outlives the link to core: a blip,
 * a core restart or the sandbox pausing doesn't end it (a dev server in it
 * keeps running). Each keeps its recent output, and core picks it back up with
 * `terminal.attach`, which replays that. Shells core never comes back for are
 * closed after ORPHAN_TTL_MS without a link.
 *
 * Each bash shell notes its folder and the command it's running in two small
 * files, so `terminal.list` can say what each was doing: core saves that with
 * a task's work, and a new sandbox opens the same terminals again (their
 * output shown above, the command run again or typed ready) through
 * `terminal.open`'s `history` and `run`.
 *
 * A browser may also connect to a shell straight (direct.ts): it's the
 * shell's `viewer`, and gets its output as well as core.
 */

const MAX_TERMINALS = 10
/** Recent output kept per shell, for core to replay after a lost link. */
const MAX_BUFFER_BYTES = 512 * 1024
/** How long shells outlive a link that doesn't come back. */
const ORPHAN_TTL_MS = 8 * 60 * 60_000
/** Output `terminal.list` gives with each shell, at most. */
const LIST_HISTORY_BYTES = 64 * 1024
/** How long a `run` waits for its `waitFor` file to go (dependencies installing). */
const WAIT_FOR_MAX_MS = 20 * 60_000
/**
 * Output goes to core at once after a quiet spell (a keystroke's echo waits
 * for nothing), then at most this often while it streams: one message
 * instead of hundreds, as VS Code's terminal does.
 */
const FLUSH_MS = 5
/** …or straight away once this much is waiting. */
const MAX_BATCH_BYTES = 64 * 1024
/** Typing in a shell connected straight tells core the sandbox is in use, at most this often. */
const ACTIVE_EVERY_MS = 10_000

/** A browser connected straight to a shell. */
export interface Viewer {
  output(chunk: Uint8Array): void
  /** The shell ended, or another browser took it over. */
  close(reason: 'ended' | 'replaced'): void
}

interface Session {
  proc: Subprocess
  terminal: Bun.Terminal
  chunks: Uint8Array[]
  bytes: number
  /** What core opened it as ('start' for an environment's start script), if anything. */
  kind: string | null
  viewer: Viewer | null
  /** When core was last told someone typed in it straight. */
  activeAt: number
}

const sessions = new Map<string, Session>()
/** The link to core, once registered. */
let core: Rpc | null = null

/** Each shell's output on its way to core (and its viewer, the same batches). */
interface Outbox {
  chunks: Uint8Array[]
  bytes: number
  timer: ReturnType<typeof setTimeout> | null
  sentAt: number
}
const outboxes = new Map<string, Outbox>()

const flushOutput = (rpc: Rpc, id: string, viewer = sessions.get(id)?.viewer) => {
  const box = outboxes.get(id)
  if (!box) return
  if (box.timer) clearTimeout(box.timer)
  box.timer = null
  if (!box.bytes) return
  const data = box.chunks.length === 1 ? box.chunks[0]! : Buffer.concat(box.chunks)
  box.chunks = []
  box.bytes = 0
  box.sentAt = Date.now()
  rpc.emitTerminalData(id, data)
  viewer?.output(data)
}

const queueOutput = (rpc: Rpc, id: string, chunk: Uint8Array) => {
  let box = outboxes.get(id)
  if (!box) outboxes.set(id, (box = { chunks: [], bytes: 0, timer: null, sentAt: 0 }))
  box.chunks.push(chunk)
  box.bytes += chunk.length
  if (box.bytes >= MAX_BATCH_BYTES) return flushOutput(rpc, id)
  if (box.timer) return
  const wait = box.sentAt + FLUSH_MS - Date.now()
  if (wait <= 0) return flushOutput(rpc, id)
  box.timer = setTimeout(() => flushOutput(rpc, id), wait)
}

const dropOutput = (id: string) => {
  const box = outboxes.get(id)
  if (box?.timer) clearTimeout(box.timer)
  outboxes.delete(id)
}
/** Every id opened since the daemon started: `once` opens one only the first time. */
const opened = new Set<string>()

/**
 * Bash setup for our shells: everything a login shell loads, then the
 * terminal title kept up to date like a real terminal's tab: the folder at
 * the prompt, the command while one runs. Apps that set their own title
 * (editors, agents) still do.
 */
const BASHRC = [
  '[ -r /etc/profile ] && . /etc/profile',
  // A login shell's profile, which usually loads ~/.bashrc itself; else ~/.bashrc.
  'if [ -r ~/.bash_profile ]; then . ~/.bash_profile',
  'elif [ -r ~/.bash_login ]; then . ~/.bash_login',
  'elif [ -r ~/.profile ]; then . ~/.profile',
  'elif [ -r ~/.bashrc ]; then . ~/.bashrc',
  'fi',
  'export PATH="$HOME/.lunal/bin:$PATH"',
  `__lunal_title() { printf '\\033]0;%s\\007' "$1"; }`,
  '__lunal_at_prompt=',
  // Where core reads what the shell is doing: its folder (at each prompt) and the command running, if any.
  '__lunal_note() { [ -n "$LUNAL_TERMINAL_STATE" ] && printf %s "$2" > "$LUNAL_TERMINAL_STATE.$1" 2>/dev/null; return 0; }',
  // The folder, with the home folder as ~ (spelled out: bash versions differ on ${PWD/#$HOME/~}).
  '__lunal_prompt() {',
  '  case "$PWD" in "$HOME" | "$HOME"/*) __lunal_title "~${PWD#"$HOME"}" ;; *) __lunal_title "$PWD" ;; esac',
  '  __lunal_note cwd "$PWD"',
  '  __lunal_note cmd ""',
  '  __lunal_at_prompt=1',
  '}',
  // Only the first command after a prompt: not completions, nor the prompt's own hooks.
  '__lunal_command() {',
  '  [ -n "$__lunal_at_prompt" ] && [ -z "$COMP_LINE" ] || return 0',
  '  case "$BASH_COMMAND" in __lunal_*) return 0 ;; esac',
  '  __lunal_at_prompt=',
  '  __lunal_title "${BASH_COMMAND:0:80}"',
  // The whole line typed (BASH_COMMAND is only its first part), from history; numbers stripped.
  '  local line; line=$(HISTTIMEFORMAT= builtin history 1 2>/dev/null)',
  '  line="${line#"${line%%[![:space:][:digit:]]*}"}"',
  '  __lunal_note cmd "${line:-$BASH_COMMAND}"',
  '}',
  "trap '__lunal_command' DEBUG",
  'PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND; }__lunal_prompt"',
  '',
].join('\n')

/** Written once, where every shell can read it. */
let bashrc: string | null = null
const bashrcPath = () => {
  if (bashrc) return bashrc
  const dir = join(tmpdir(), 'lunal-daemon')
  mkdirSync(dir, { recursive: true })
  bashrc = join(dir, 'bashrc')
  writeFileSync(bashrc, BASHRC, { mode: 0o644 })
  return bashrc
}

const shell = () => (Bun.which('bash') ? ['bash', '--rcfile', bashrcPath(), '-i'] : ['sh', '-l'])

/** Where a shell's folder and command are noted: `<this>.cwd`, `<this>.cmd`. */
const statePath = (id: string) => {
  const dir = join(tmpdir(), 'lunal-daemon', 'terminals')
  mkdirSync(dir, { recursive: true })
  return join(dir, id.replace(/[^\w-]/g, '_'))
}

const readNote = (id: string, which: 'cwd' | 'cmd') => {
  try {
    return readFileSync(`${statePath(id)}.${which}`, 'utf8').trim() || null
  } catch {
    return null
  }
}

const close = (id: string) => {
  const session = sessions.get(id)
  if (!session) return
  sessions.delete(id)
  dropOutput(id)
  session.viewer?.close('ended')
  session.proc.kill('SIGHUP')
  session.terminal.close()
}

/** The last `max` bytes of a shell's output, from the start of a line where it can. */
const tailOf = (chunks: Uint8Array[], max: number) => {
  const all = Buffer.concat(chunks)
  if (all.length <= max) return all
  const cut = all.subarray(all.length - max)
  const line = cut.indexOf(0x0a)
  return line >= 0 && line < cut.length - 1 ? cut.subarray(line + 1) : cut
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Types `command` into a shell once it's ready: after `waitFor` (a file) is
 * gone and the shell has shown its prompt. With `enter` it runs; without, it
 * waits at the prompt for the user.
 */
const typeWhenReady = async (id: string, command: string, enter: boolean, waitFor: string | undefined) => {
  if (waitFor) {
    const until = Date.now() + WAIT_FOR_MAX_MS
    while (existsSync(waitFor) && Date.now() < until && sessions.has(id)) await sleep(1000)
  }
  // Its prompt: a note of its folder, which bash writes there (or, for sh, a moment).
  const until = Date.now() + 15_000
  while (sessions.has(id) && !readNote(id, 'cwd') && Date.now() < until) await sleep(100)
  await sleep(150)
  sessions.get(id)?.terminal.write(enter ? `${command}\r` : command)
}

/**
 * Connects a browser straight to a shell, in place of any before it. Its
 * output from here on goes to `viewer` too; core is told where that starts
 * (`terminal.direct`, after all the output it has had). Null when there's no
 * such shell, or no link to core to tell.
 */
export const viewTerminal = (id: string, viewer: Viewer) => {
  const session = sessions.get(id)
  if (!session || !core?.linked) return null
  // What's waiting goes to whoever had it; the rest to this browser too, from where core is told.
  flushOutput(core, id)
  session.viewer?.close('replaced')
  core.emit('terminal.direct', { id })
  session.viewer = viewer
  return {
    /** Keystrokes from that browser. */
    input: (data: string) => {
      if (sessions.get(id) !== session) return
      session.terminal.write(data)
      const now = Date.now()
      if (now - session.activeAt < ACTIVE_EVERY_MS) return
      session.activeAt = now
      core?.emit('terminal.active', { id })
    },
    /** The shell's recent output, to start the browser's screen over from. */
    history: () => [...session.chunks],
    detach: () => {
      if (session.viewer === viewer) session.viewer = null
    },
  }
}

export const registerTerminal = (rpc: Rpc) => {
  core = rpc
  rpc.on('terminal.open', async (raw) => {
    const params = p.object(raw)
    const id = p.string(params, 'id', 64)
    const cols = p.int(params, 'cols', 10, 500)
    const rows = p.int(params, 'rows', 5, 200)
    const cwd = p.optionalString(params, 'cwd')
    const env = p.env(params)
    const kind = p.optionalString(params, 'kind', 32) ?? null
    // Output shown above the new shell's (a terminal brought back from a saved sandbox).
    const history = p.optionalString(params, 'history', 256 * 1024)
    const run = p.optionalString(params, 'run', 16 * 1024)
    const enter = params.enter !== false
    const waitFor = p.optionalString(params, 'waitFor')
    // Opened by core on its own (a start script): only the first time since the daemon started.
    if (params.once === true && opened.has(id)) return { pid: null, skipped: true }
    if (sessions.has(id)) throw new MethodError('exists', 'A terminal with that id is already open.')
    if (sessions.size >= MAX_TERMINALS) throw new MethodError('too_many', `Up to ${MAX_TERMINALS} terminals at once.`)
    opened.add(id)

    const state = statePath(id)
    for (const which of ['cwd', 'cmd']) writeFileSync(`${state}.${which}`, '')
    // A folder that isn't there (any more) would stop the shell starting.
    const folder = cwd && existsSync(cwd) ? cwd : homedir()
    const proc = Bun.spawn(shell(), {
      cwd: folder,
      env: { ...process.env, ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LUNAL_TERMINAL_STATE: state },
      terminal: {
        cols,
        rows,
        name: 'xterm-256color',
        data: (_terminal, data) => {
          const chunk = new Uint8Array(data)
          const session = sessions.get(id)
          if (session) {
            session.chunks.push(chunk)
            session.bytes += chunk.length
            while (session.bytes > MAX_BUFFER_BYTES && session.chunks.length > 1) session.bytes -= session.chunks.shift()!.length
          }
          queueOutput(rpc, id, chunk)
        },
      },
    })
    const seeded = history ? [new Uint8Array(Buffer.from(history, 'base64'))] : []
    sessions.set(id, { proc, terminal: proc.terminal!, chunks: seeded, bytes: seeded[0]?.length ?? 0, kind, viewer: null, activeAt: 0 })
    if (run) void typeWhenReady(id, run, enter, waitFor)
    void proc.exited.then((exitCode) => {
      // Closed by us (close or a dropped link) is no news to core.
      const session = sessions.get(id)
      if (session?.proc !== proc) return
      sessions.delete(id)
      proc.terminal?.close()
      // Its last words first.
      flushOutput(rpc, id, session.viewer)
      dropOutput(id)
      session.viewer?.close('ended')
      rpc.emit('terminal.exit', { id, code: exitCode })
    })
    return { pid: proc.pid }
  })

  rpc.on('terminal.close', async (raw) => {
    close(p.string(p.object(raw), 'id', 64))
    return null
  })

  // What each shell is doing, for core to save with the task's work.
  rpc.on('terminal.list', async (raw) => {
    const withHistory = p.object(raw ?? {}).history === true
    return [...sessions.entries()].map(([id, session]) => ({
      id,
      kind: session.kind,
      cwd: readNote(id, 'cwd'),
      command: readNote(id, 'cmd'),
      ...(withHistory && { history: tailOf(session.chunks, LIST_HISTORY_BYTES).toString('base64') }),
    }))
  })

  rpc.on('terminal.attach', async (raw) => {
    const params = p.object(raw)
    const session = sessions.get(p.string(params, 'id', 64))
    if (!session) throw new MethodError('not_found', 'No such terminal.')
    session.terminal.resize(p.int(params, 'cols', 10, 500), p.int(params, 'rows', 5, 200))
    return { pid: session.proc.pid, data: Buffer.concat(session.chunks).toString('base64') }
  })

  rpc.onNotify('terminal.input', (raw) => {
    const params = p.object(raw)
    sessions.get(p.string(params, 'id', 64))?.terminal.write(p.string(params, 'data', 1024 * 1024))
  })

  rpc.onNotify('terminal.resize', (raw) => {
    const params = p.object(raw)
    sessions.get(p.string(params, 'id', 64))?.terminal.resize(p.int(params, 'cols', 10, 500), p.int(params, 'rows', 5, 200))
  })

  // The link dropping doesn't end the shells (core picks them back up), unless it never returns.
  let orphaned: ReturnType<typeof setTimeout> | null = null
  rpc.onDisconnect(() => {
    if (orphaned) clearTimeout(orphaned)
    orphaned = setTimeout(() => {
      if (rpc.linked) return
      for (const id of [...sessions.keys()]) close(id)
    }, ORPHAN_TTL_MS)
    orphaned.unref?.()
  })
}
