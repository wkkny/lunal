import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { githubAccessSchema, legacyAccess, readOnly, tokenPermissions } from '../src/lib/github-access.js'
import { ghWrapper } from '../src/services/gh-wrapper.js'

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

test('gh resolves origin, honors repo overrides, refreshes credentials and respects personal tokens', () => {
  const home = mkdtempSync(join(tmpdir(), 'lunal-gh-'))
  try {
    const bin = join(home, '.lunal/bin')
    mkdirSync(bin, { recursive: true })
    const script = (path: string, body: string) => writeFileSync(path, body, { mode: 0o700 })
    script(join(bin, 'gh'), ghWrapper)
    script(join(home, 'gh'), '#!/bin/sh\necho "$GH_TOKEN"')
    script(join(home, 'git'), '#!/bin/sh\necho https://github.com/a/first.git')
    script(join(bin, 'git-credential-lunal'), `#!/bin/sh
[ "$2" = gh ] || exit 1
echo x >> "$HOME/count"
sed -n "s|^path=|password=$(wc -l < "$HOME/count" | tr -d ' ')-|p"`)
    const run = (args: string[], token = '') => execFileSync(join(bin, 'gh'), args, {
      env: { HOME: home, PATH: [bin, home, '/bin', '/usr/bin'].join(':'), GH_TOKEN: token },
      encoding: 'utf8',
    }).trim()
    expect(run(['issue', 'list'])).toBe('1-a/first')
    expect(run(['pr', 'list', '-R', 'b/second'])).toBe('2-b/second')
    expect(run(['issue', 'list'], 'personal')).toBe('personal')
    expect(run(['issue', 'list'])).toBe('3-a/first')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('shared sandboxes use the intersection, including after deletion', async () => {
  const { vi } = await import('vitest')
  const { prisma } = await import('../src/lib/prisma.js')
  const { sandboxAccess } = await import('../src/services/github-service.js')
  const lookup = vi.spyOn(prisma.task, 'findMany')
  try {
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
  } finally {
    lookup.mockRestore()
  }
})
