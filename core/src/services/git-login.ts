import { ghWrapper } from './gh-wrapper.js'
import { env } from '../config/env.js'
import type { Sandbox } from '../generated/prisma/client.js'
import { GIT_TOKEN_TTL_MS, gitHelperToken } from '../lib/crypto.js'
import { prisma } from '../lib/prisma.js'
import { daemonStatus } from './daemon-gateway.js'
import { callSandbox } from './daemon-service.js'
import { quote } from './repo-service.js'
import { markSetup, setupKey, setupOf } from './sandbox-setup.js'

/*
 * Sets git in a sandbox up to log in to GitHub by itself: a credential helper
 * that asks core (sandbox-git.ts) for a short-lived token for the repo each
 * time git needs one. So a `git push` from the terminal or by the agent just
 * works, and no GitHub token is kept in the sandbox.
 *
 * The helper holds its own git token (lib/crypto.ts gitHelperToken), never the
 * daemon's: anything in the sandbox can read the file, and that token is good
 * only for the credential endpoint, for this sandbox, for GIT_TOKEN_TTL_MS, and
 * until the sandbox's token version moves on. So it's rewritten with a fresh
 * one on agent runs and terminal opens once it's past half its life or its
 * version is stale.
 */

const HELPER = '$HOME/.lunal/bin/git-credential-lunal'

/** Rewritten once less than this is left of its token. */
const REFRESH_WITHIN_MS = GIT_TOKEN_TTL_MS / 2

/** What the sandbox's helper holds, kept on its row: `<token version>.<expires (ms)>`. */
const SETUP_KEY = 'gitLogin'
const GH_WRAPPER_KEY = setupKey(ghWrapper)

const parseSetup = (value: unknown) => {
  const [version, expiresAt] = typeof value === 'string' ? value.split('.').map(Number) : []
  return Number.isInteger(version) && Number.isFinite(expiresAt) ? { version: version!, expiresAt: expiresAt! } : null
}

/** Setups in flight, by sandbox: concurrent callers share one. */
const inflight = new Map<string, Promise<void>>()

/** Refreshes due, by sandbox: a terminal left open for hours still gets a fresh token in time. */
const refreshes = new Map<string, NodeJS.Timeout>()

/** How soon a refresh that failed is tried again. */
const RETRY_MS = 5 * 60_000

/** How long a caller waits for git to be set up before going on without it. */
const WAIT_MS = 5_000

/** The helper: git runs it with "get" and the host and path on stdin; it prints the login, or nothing. */
export const helperScript = (url: string, token: string) =>
  [
    '#!/bin/sh',
    '# Lunal: logs git in to GitHub with a short-lived token for this repo.',
    '[ "$1" = get ] || exit 0',
    'input=$(cat)',
    'host=$(printf "%s\\n" "$input" | sed -n "s/^host=//p")',
    'path=$(printf "%s\\n" "$input" | sed -n "s/^path=//p")',
    '[ "$host" = github.com ] && [ -n "$path" ] || exit 0',
    `url=${quote(`${url.replace(/\/$/, '')}/sandbox-git/credential`)}`,
    `auth=${quote(`Authorization: Bearer ${token}`)}`,
    // The header goes to curl on stdin (printf is built in), not on its command line, where anything in
    // the sandbox could list it. wget can't take one that way: there it's on the command line while it runs.
    '[ "$2" != gh ] || url="$url?client=gh"',
    'if command -v curl >/dev/null 2>&1; then',
    '  printf "%s\\n" "$auth" | curl -fsS --max-time 20 -G -H @- --data-urlencode "path=$path" "$url" 2>/dev/null',
    'else',
    '  enc=$(printf "%s" "$path" | sed "s/[^A-Za-z0-9._~/-]/%&/g")',
    '  case "$url" in *client=gh) sep="&" ;; *) sep="?" ;; esac',
    '  wget -qO- --timeout=20 --header="$auth" "$url${sep}path=$enc" 2>/dev/null',
    'fi',
    'exit 0',
  ].join('\n')

/**
 * Puts the helper in place with a fresh token and points git at it for
 * github.com, unless the one there is current and has long enough left.
 * Quietly skipped where it can't be.
 */
export const ensureGitLogin = (userId: string, sandbox: Pick<Sandbox, 'id'>) => {
  if (!env.SANDBOX_API_URL) return Promise.resolve()
  const running = inflight.get(sandbox.id)
  if (running) return running
  const job = setUp(userId, sandbox.id, env.SANDBOX_API_URL).finally(() => inflight.delete(sandbox.id))
  inflight.set(sandbox.id, job)
  return job
}

/**
 * ensureGitLogin, waited for at most WAIT_MS and never failing: for a caller
 * about to hand the sandbox to someone who may push (a terminal, an agent run).
 */
export const freshenGitLogin = (userId: string, sandboxId: string) =>
  Promise.race([ensureGitLogin(userId, { id: sandboxId }).catch(() => {}), new Promise<void>((resolve) => setTimeout(resolve, WAIT_MS).unref())])

/**
 * After the sandbox's token version moved on (its daemon was started over),
 * gives its helper a token at the new version, if git was set up there: the
 * old one stopped working with the bump.
 */
export const renewGitLogin = async (userId: string, sandboxId: string) => {
  // A setup already running read the old version: let it finish, then set up again at the new one.
  await inflight.get(sandboxId)?.catch(() => {})
  const row = await prisma.sandbox.findUnique({ where: { id: sandboxId }, select: { setup: true } })
  if (row && parseSetup(setupOf(row)[SETUP_KEY])) await freshenGitLogin(userId, sandboxId)
}

/**
 * Runs ensureGitLogin again in `delayMs` (when the token there is due a
 * refresh, or to retry one that failed), if the sandbox's daemon is still
 * connected then. A sandbox whose daemon left is set up again on next use.
 */
const scheduleRefresh = (userId: string, sandboxId: string, delayMs: number) => {
  clearTimeout(refreshes.get(sandboxId))
  const timer = setTimeout(() => {
    refreshes.delete(sandboxId)
    if (daemonStatus(sandboxId).connected) void ensureGitLogin(userId, { id: sandboxId }).catch(() => {})
  }, Math.max(delayMs, 60_000))
  timer.unref()
  refreshes.set(sandboxId, timer)
}

const setUp = async (userId: string, sandboxId: string, apiUrl: string, tries = 2): Promise<void> => {
  // Read now, not from the caller's row: a daemon restart just before may have moved the version on.
  const row = await prisma.sandbox.findUnique({ where: { id: sandboxId }, select: { tokenVersion: true, setup: true } })
  if (!row) return
  const there = parseSetup(setupOf(row)[SETUP_KEY])
  if (setupOf(row).ghWrapper === GH_WRAPPER_KEY && there && there.version === row.tokenVersion && there.expiresAt - Date.now() > REFRESH_WITHIN_MS) {
    // Current: make sure a refresh is due before it runs out (this server may have restarted since it was written).
    if (!refreshes.has(sandboxId)) scheduleRefresh(userId, sandboxId, there.expiresAt - REFRESH_WITHIN_MS - Date.now() + 60_000)
    return
  }

  const { token, expiresAt } = gitHelperToken(sandboxId, row.tokenVersion)
  const command = [
    'set -e',
    // Nothing written here is for anyone else: the helper holds a token.
    'umask 077',
    'mkdir -p "$HOME/.lunal/bin"',
    // Written aside and moved into place, so git never runs a half-written helper. The file aside is
    // a new one with a name nobody can guess (mktemp), so it can't be read or swapped in the meantime.
    'tmp=$(mktemp "$HOME/.lunal/bin/.git-credential-lunal.XXXXXXXX")',
    'trap \'rm -f "$tmp"\' EXIT',
    'printf %s "$LUNAL_HELPER" | base64 -d > "$tmp"',
    'chmod 700 "$tmp"',
    `mv -f "$tmp" "${HELPER}"`,
    'tmp=$(mktemp "$HOME/.lunal/bin/.gh.XXXXXXXX")',
    'printf %s "$LUNAL_GH" | base64 -d > "$tmp"',
    'chmod 700 "$tmp"',
    'mv -f "$tmp" "$HOME/.lunal/bin/gh"',
    // Agent commands often start a login shell that resets the daemon's PATH.
    'for profile in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do',
    '  [ -f "$profile" ] && break',
    'done',
    'if ! grep -Fq "# Lunal GitHub CLI" "$profile" 2>/dev/null; then',
    `  printf '\\n%s\\n' 'export PATH="$HOME/.lunal/bin:$PATH" # Lunal GitHub CLI' >> "$profile" || true`,
    'fi',
    // Only for github.com, with the repo's path, so the token asked for is that repo's.
    'git config --global --replace-all credential.https://github.com.helper ""',
    `git config --global --add credential.https://github.com.helper "${HELPER}"`,
    'git config --global credential.https://github.com.useHttpPath true',
  ].join('\n')
  const result = await callSandbox(userId, sandboxId, 'exec', {
    command,
    env: { LUNAL_GH: Buffer.from(ghWrapper).toString('base64'), LUNAL_HELPER: Buffer.from(helperScript(apiUrl, token)).toString('base64') },
    timeoutMs: 20_000,
  }).catch(() => null)
  if (result?.exitCode !== 0) return scheduleRefresh(userId, sandboxId, RETRY_MS)
  // The version may have moved on while the helper was written (getting the daemon connected can start it
  // over): then its token is already dead, so write it again at the new one.
  const now = await prisma.sandbox.findUnique({ where: { id: sandboxId }, select: { tokenVersion: true } })
  if (!now) return
  if (now.tokenVersion !== row.tokenVersion) return tries > 1 ? setUp(userId, sandboxId, apiUrl, tries - 1) : scheduleRefresh(userId, sandboxId, RETRY_MS)
  await markSetup(sandboxId, { ghWrapper: GH_WRAPPER_KEY, [SETUP_KEY]: `${row.tokenVersion}.${expiresAt}` })
  scheduleRefresh(userId, sandboxId, expiresAt - REFRESH_WITHIN_MS - Date.now() + 60_000)
}
