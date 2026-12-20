import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { githubAccessSchema, legacyAccess, readOnly, tokenPermissions } from '../src/lib/github-access.js'
import { prisma } from '../src/lib/prisma.js'
import { getRepoAccess, sandboxAccess } from '../src/services/github-service.js'
import { ghWrapper } from '../src/services/gh-wrapper.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

test('Git never requests API scopes and clone never requests write', () => {
  expect(tokenPermissions(legacyAccess, true, 'pull')).toEqual({ contents: 'read' })
  expect(tokenPermissions(legacyAccess, true, 'git')).toEqual({ contents: 'write' })
  expect(tokenPermissions(readOnly, true, 'git')).toEqual({ contents: 'read' })
  expect(githubAccessSchema.safeParse({ ...legacyAccess, contents: 'off' }).success).toBe(false)
})

test('CLI permissions omit disabled scopes and cap writes for readers', () => {
  expect(tokenPermissions(legacyAccess, false, 'gh')).toEqual({ contents: 'read', pull_requests: 'read' })
  expect(tokenPermissions({ ...readOnly, issues: 'write' }, true, 'gh')).toEqual({ contents: 'read', issues: 'write' })
})

const tempHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'lunal-gh-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  return home
}

const ghFixture = () => {
  const home = tempHome()
  const bin = join(home, '.lunal/bin')
  const wrapper = join(bin, 'gh')
  const log = join(home, 'requests')
  mkdirSync(bin, { recursive: true })
  const script = (path: string, body: string) => writeFileSync(path, body, { mode: 0o700 })
  script(wrapper, ghWrapper)
  script(join(home, 'gh'), '#!/bin/sh\nprintf "%s\\0" "$GH_TOKEN" "$@"')
  script(join(home, 'git'), '#!/bin/sh\necho "$ORIGIN"')
  script(join(bin, 'git-credential-lunal'), `#!/bin/sh
[ "$1 $2" = "get gh" ] || exit 1
repo=$(sed -n 's/^path=//p')
echo "$repo" >> "$LOG"
[ -n "$DENY" ] || echo "password=$repo"`)
  writeFileSync(log, '')

  const run = (args: string[], env: NodeJS.ProcessEnv = {}, file = wrapper) => {
    const output = execFileSync(file, args, {
      env: { HOME: home, PATH: [bin, home, '/bin', '/usr/bin'].join(':'), LOG: log, ORIGIN: 'https://github.com/a/first.git', ...env },
      encoding: 'utf8',
      timeout: 3000,
      stdio: 'pipe',
    })
    const [token, ...forwarded] = output.split('\0')
    expect(forwarded).toEqual([...args, ''])
    return token
  }
  return { home, bin, wrapper, run, requests: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

test('gh authenticates each invocation unless the caller already supplied credentials', () => {
  const { run, requests } = ghFixture()
  expect(run(['issue', 'list'])).toBe('a/first')
  expect(run(['pr', 'list', '-R', 'b/second'])).toBe('b/second')
  expect(run(['issue', 'list'], { GH_TOKEN: 'personal' })).toBe('personal')
  expect(run(['issue', 'list'], { GITHUB_TOKEN: 'personal' })).toBe('')
  expect(run(['issue', 'list'])).toBe('a/first')
  expect(requests()).toEqual(['a/first', 'b/second', 'a/first'])
  expect(() => run(['issue', 'list'], { DENY: '1' })).toThrow('could not authorize a/first')
})

test('gh finds its sibling helper and skips all names for itself regardless of HOME', () => {
  const { home, bin, wrapper, run } = ghFixture()
  const alias = join(home, 'alias')
  symlinkSync(home, alias)
  const links = join(home, 'links')
  mkdirSync(links)
  const link = join(links, 'gh')
  symlinkSync('../.lunal/bin/gh', link)
  const PATH = [links, join(alias, '.lunal/bin'), bin, home, '/bin', '/usr/bin'].join(':')
  for (const HOME of [undefined, links, alias, home + '/']) {
    expect(run(['pr', 'list'], { PATH, HOME }, wrapper)).toBe('a/first')
  }
  // Simulate older BSD readlink without -f, including a relative symlink.
  writeFileSync(join(home, 'readlink'), '#!/bin/sh\n[ "$1" != -f ] || exit 1\nexec /usr/bin/readlink "$@"', { mode: 0o700 })
  expect(run(['pr', 'list'], { PATH, HOME: undefined }, link)).toBe('a/first')
  symlinkSync('/usr/bin/readlink', join(links, 'readlink'))
  expect(() => run(['pr', 'list'], { PATH: [links, bin].join(':') })).toThrow('GitHub CLI is missing')
})

test('gh consumes flag values and uses the last explicit repository before --', () => {
  const { run } = ghFixture()
  expect(run(['issue', 'create', '-t', 'Fix -R bug', '-b', '-R fails'])).toBe('a/first')
  expect(run(['pr', 'comment', '1', '--body', '--repo=x/y'])).toBe('a/first')
  expect(run(['issue', 'edit', '1', '--add-label', '--repo=x/y'])).toBe('a/first')
  expect(run(['issue', 'edit', '1', '--add-label=bug', '-R', 'b/second'])).toBe('b/second')
  expect(run(['pr', 'comment', '1', '-b', '--help', '-Rother/repo'])).toBe('other/repo')
  expect(run(['issue', 'list', '--search', '-R', '--repo=one/two', '-R', 'three/four'])).toBe('three/four')
  expect(run(['-R', 'a/b', 'pr', 'list', '--repo', 'c/d', '--repo=e/f', '--', '-Rx/y'])).toBe('e/f')
  expect(run(['pr', 'merge', '-s', '-R', 'last/repo'])).toBe('last/repo')
  expect(run(['pr', 'list'], { GH_REPO: 'GitHub.com/user/project' })).toBe('user/project')
  expect(run(['pr', 'list', '-R=cli/repo'], { GH_REPO: 'user/project' })).toBe('cli/repo')
})

test('gh resolves positional targets both outside a checkout and inside a different checkout', () => {
  const { run } = ghFixture()
  for (const ORIGIN of ['', 'https://github.com/a/first.git']) {
    for (const args of [
      ['pr', 'view', 'https://github.com/Owner/Repo/pull/42'],
      ['issue', 'view', '--json', 'title', 'https://GitHub.com/Owner/Repo/issues/9#comment'],
      ['api', 'repos/Owner/Repo/issues'],
      ['api', '-X', 'GET', '-H', 'Accept: application/json', '/repos/Owner/Repo/issues'],
      ['api', '-f', 'body=--repo=x/y', 'repos/Owner/Repo?per_page=1'],
      ['repo', 'view', 'Owner/Repo'],
      ['repo', 'view', 'https://github.com/Owner/Repo.git'],
    ]) expect(run(args, { ORIGIN })).toBe('Owner/Repo')
  }
  expect(run(['api', 'repos/{owner}/{repo}/issues'])).toBe('a/first')
  expect(run(['api', '/repos/{owner}/{repo}/issues'], { ORIGIN: '' })).toBe('')
})

test('gh normalizes GitHub origins without changing the repo name', () => {
  const { run } = ghFixture()
  for (const ORIGIN of [
    'ssh://git@github.com/Owner/Repo.git',
    'git@GitHub.com:Owner/Repo.git',
    'https://user@GitHub.com/Owner/Repo.git',
    'https://GITHUB.COM/Owner/Repo/',
  ]) expect(run(['issue', 'list'], { ORIGIN })).toBe('Owner/Repo')
})

test('gh never substitutes origin credentials for a different host', () => {
  const { run, requests } = ghFixture()
  expect(run(['pr', 'list', '-R', 'ghe.example.com/org/repo'])).toBe('')
  expect(run(['pr', 'list', '-Rorg/repo', '--repo=ghe.example.com/org/repo'])).toBe('')
  expect(run(['issue', 'view', 'https://ghe.example.com/org/repo/issues/1'])).toBe('')
  expect(run(['repo', 'view', 'ghe.example.com/org/repo'])).toBe('')
  expect(run(['api', '--hostname', 'ghe.example.com', 'repos/org/repo'])).toBe('')
  expect(run(['pr', 'list'], { GH_REPO: 'ghe.example.com/org/repo' })).toBe('')
  expect(run(['pr', 'list'], { GH_HOST: 'ghe.example.com' })).toBe('')
  expect(run(['pr', 'list'], { ORIGIN: 'https://github.com.example.com/a/first.git' })).toBe('')
  expect(requests()).toEqual([])
})

test('gh local commands, help and auth management work even when credentials are unavailable', () => {
  const { run, requests } = ghFixture()
  for (const args of [
    [], ['--help'], ['-h'], ['--version'], ['version'], ['help', 'issue'], ['issue', '--help'], ['pr', 'list', '--help'],
    ['completion', '-s', 'bash'], ['config', 'list'], ['alias', 'list'], ['issue'],
    ['auth', 'login'], ['auth', 'logout'], ['auth', 'refresh'], ['auth', 'switch'], ['auth', 'setup-git'],
  ]) expect(run(args, { DENY: '1' })).toBe('')
  expect(requests()).toEqual([])
})

test('shared sandboxes use the intersection, including after deletion', async () => {
  const lookup = vi.spyOn(prisma.task, 'findMany')
  const standalone = { standaloneRepo: true, environment: null }
  const restricted = { standaloneRepo: false, environment: { githubAccess: { ...readOnly, issues: 'read' } } }
  lookup.mockResolvedValueOnce([standalone] as never)
  expect(await sandboxAccess('u', 's')).toEqual(legacyAccess)
  lookup.mockResolvedValueOnce([standalone, restricted] as never)
  expect(await sandboxAccess('u', 's')).toEqual(readOnly)
  lookup.mockResolvedValueOnce([{ standaloneRepo: false, environment: null }] as never)
  expect(await sandboxAccess('u', 's')).toEqual(readOnly)
  lookup.mockResolvedValueOnce([])
  await expect(sandboxAccess('u', 's')).rejects.toThrow('No active task')
})

test('read-only pushes fail before looking up a user token', async () => {
  const connection = vi.spyOn(prisma.gitHubConnection, 'findUnique').mockResolvedValue(null)
  await expect(getRepoAccess('u', 'owner/repo', 'push', readOnly)).rejects.toMatchObject({ status: 403, code: 'github_read_only' })
  expect(connection).not.toHaveBeenCalled()
})

test('credential failures log the sandbox, repo, client and reason without exposing the bearer token', async () => {
  const { gitHelperToken } = await import('../src/lib/crypto.js')
  const { sandboxGitRouter } = await import('../src/routes/sandbox-git.js')
  const sandbox = { id: 's', userId: 'u', tokenVersion: 1, status: 'RUNNING', repos: [{ fullName: 'Owner/Repo' }] }
  vi.spyOn(prisma.sandbox, 'findUnique').mockResolvedValue(sandbox as never)
  vi.spyOn(prisma.task, 'findMany').mockResolvedValue([])
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const server = express().use(sandboxGitRouter).listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
  const { token } = gitHelperToken(sandbox.id, sandbox.tokenVersion)
  for (const client of ['gh', 'git']) {
    const response = await fetch(`http://127.0.0.1:${address.port}/credential?path=owner/repo.git&client=${client}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(response.status).toBe(403)
    expect(await response.text()).toBe('')
    expect(warn).toHaveBeenLastCalledWith('[sandbox-git] credential failed', {
      sandboxId: 's', fullName: 'Owner/Repo', client, message: 'No active task for this sandbox.',
    })
  }
  expect(JSON.stringify(warn.mock.calls)).not.toContain(token)
})

test('setup upgrades legacy and stale wrappers atomically and skips the current hash', async () => {
  const { env } = await import('../src/config/env.js')
  const { ensureGitLogin } = await import('../src/services/git-login.js')
  const daemon = await import('../src/services/daemon-service.js')
  const setup = await import('../src/services/sandbox-setup.js')
  const originalUrl = env.SANDBOX_API_URL
  env.SANDBOX_API_URL = 'https://core.example.com'
  onTestFinished(() => { env.SANDBOX_API_URL = originalUrl })
  const home = tempHome()
  const bin = join(home, '.lunal/bin')
  const wrapper = join(bin, 'gh')
  const old = join(home, 'old')
  mkdirSync(bin, { recursive: true })
  writeFileSync(wrapper, 'old version')
  linkSync(wrapper, old)
  const row = { tokenVersion: 1, setup: { gitLogin: `1.${Date.now() + 12 * 3600_000}`, ghWrapper: true as string | boolean } }
  vi.spyOn(prisma.sandbox, 'findUnique').mockResolvedValue(row as never)
  const mark = vi.spyOn(setup, 'markSetup').mockResolvedValue(1)
  const call = vi.spyOn(daemon, 'callSandbox').mockResolvedValue({ exitCode: 0 } as never)
  const install = () => ensureGitLogin('u', { id: 'sandbox' })
  await install()
  expect(call).toHaveBeenCalledTimes(1)
  const { command, env: vars } = call.mock.calls[0]![3] as { command: string; env: Record<string, string> }
  const run = (overrides = {}) => execFileSync('/bin/sh', ['-c', command], {
    env: { HOME: home, PATH: '/usr/bin:/bin', ...vars, ...overrides },
    stdio: 'pipe',
  })
  // Fail only the wrapper rename, after writing and chmodding its temporary file.
  writeFileSync(join(home, 'mv'), '#!/bin/sh\ncase "$2" in */.gh.*) exit 1 ;; esac\nexec /bin/mv "$@"', { mode: 0o700 })
  expect(() => run({ PATH: `${home}:/usr/bin:/bin` })).toThrow()
  expect(readFileSync(wrapper, 'utf8')).toBe('old version')
  expect(readdirSync(bin).sort()).toEqual(['gh', 'git-credential-lunal'])
  run()
  expect(readFileSync(old, 'utf8')).toBe('old version')
  expect(readFileSync(wrapper, 'utf8')).toBe(ghWrapper)
  expect(statSync(wrapper).mode & 0o777).toBe(0o700)
  const key = setup.setupKey(ghWrapper)
  expect(mark).toHaveBeenCalledWith('sandbox', expect.objectContaining({ ghWrapper: key }))
  row.setup.ghWrapper = 'stale'
  await install()
  expect(call).toHaveBeenCalledTimes(2)
  row.setup.ghWrapper = key
  await install()
  expect(call).toHaveBeenCalledTimes(2)
})

test('environment DTOs validate persisted GitHub access before exposing it', async () => {
  const { toEnvironmentDto } = await import('../src/services/environment-service.js')
  const dto = (githubAccess: unknown) => toEnvironmentDto({ snapshots: [], githubAccess } as never)
  expect(dto(null).githubAccess).toEqual(legacyAccess)
  expect(dto({ ...readOnly, contents: 'off' }).githubAccess).toEqual(legacyAccess)
  expect(dto({ ...readOnly, extra: true }).githubAccess).toEqual(readOnly)
})

test('daemon discovers the wrapper and local bin from the OS when HOME is unset', async () => {
  const { withLoginPath } = await import('../../daemon/src/login-path.js')
  vi.stubEnv('HOME', undefined)
  vi.stubEnv('PATH', '/daemon')
  vi.stubEnv('PNPM_HOME', undefined)
  vi.stubGlobal('Bun', { spawn: () => ({ stdout: '/login\n/npm\n', exited: Promise.resolve(0) }) })
  await withLoginPath()
  expect(process.env.PATH).toBe(`${homedir()}/.lunal/bin:/login:/npm/bin:${homedir()}/.local/bin:/daemon`)
})
