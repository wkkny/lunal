import { homedir } from 'node:os'

/*
 * Agents are installed from a login shell (exec.ts), mostly with `npm i -g`,
 * and started by the daemon with its own PATH. Neither PATH need hold where
 * the install went: Debian's /etc/profile sets PATH afresh in every login
 * shell, dropping the image's ~/.npm-global/bin (where NPM_CONFIG_PREFIX
 * sends global installs), and the daemon itself was started from one. Some
 * images add more in a login shell (nvm's node, ~/.local/bin). So before an
 * agent starts, the daemon's PATH gets a login shell's, plus the folders
 * global installs go to: npm's, pnpm's and ~/.local/bin. Read again only after
 * a command has run since (an install may have added to it).
 */

const READ_TIMEOUT_MS = 10_000

let stale = true
let reading: Promise<void> | null = null
/** Where `npm i -g` puts commands, once known: it doesn't move. */
let npmBin: string | null = null

/** A command ran: the login shell's PATH may have changed. */
export const markPathStale = () => {
  stale = true
}

/** Each folder once, in order. */
const merge = (...paths: (string | undefined)[]) => {
  const seen = new Set<string>()
  const entries: string[] = []
  for (const entry of paths.flatMap((path) => path?.split(':') ?? [])) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    entries.push(entry)
  }
  return entries.join(':')
}

/** The login shell's PATH, then where global installs go, then the daemon's own. */
export const withLoginPath = async () => {
  if (!stale) return
  reading ??= (async () => {
    stale = false
    const script = npmBin
      ? 'printf "%s\\n" "$PATH"'
      : 'printf "%s\\n" "$PATH"; if command -v npm >/dev/null 2>&1; then npm prefix -g 2>/dev/null; fi'
    const proc = Bun.spawn(['bash', '-lc', script], { env: process.env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const timer = setTimeout(() => proc.kill('SIGKILL'), READ_TIMEOUT_MS)
    try {
      const [path, prefix] = (await new Response(proc.stdout).text()).split('\n').map((line) => line.trim())
      if ((await proc.exited) !== 0 || !path) return
      if (prefix?.startsWith('/')) npmBin = `${prefix.replace(/\/+$/, '')}/bin`
      const home = process.env.HOME || homedir()
      process.env.PATH = merge(`${home}/.lunal/bin`, path, npmBin ?? undefined, process.env.PNPM_HOME, `${home}/.local/bin`, process.env.PATH)
    } finally {
      clearTimeout(timer)
    }
  })()
    .catch(() => {})
    .finally(() => {
      reading = null
    })
  await reading
}
