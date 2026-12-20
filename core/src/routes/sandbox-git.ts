import { Router } from 'express'
import { verifyGitHelperToken } from '../lib/crypto.js'
import { prisma } from '../lib/prisma.js'
import { getRepoAccess, sandboxAccess } from '../services/github-service.js'
import { sandboxRepos } from '../services/repo-service.js'

/*
 * GitHub logins for git inside a sandbox: its credential helper
 * (git-credential-lunal, set up by git-login.ts) asks here whenever git
 * talks to github.com, with the sandbox's git helper token (scoped to this
 * endpoint, short-lived, revocable; see lib/crypto.ts). The answer is a
 * short-lived token for that one repo, and only for the repos cloned in that
 * sandbox, so `git push` and `git pull` work from its terminal and its agent
 * with nothing stored there.
 */

export const sandboxGitRouter = Router()

/** ?path=owner/name.git (as git gives it) → git's credential format: username and password lines. */
sandboxGitRouter.get('/credential', async (req, res) => {
  const header = req.get('authorization') ?? ''
  const sandbox = header.startsWith('Bearer ')
    ? await verifyGitHelperToken(header.slice(7).trim(), (id) => prisma.sandbox.findUnique({ where: { id } }))
    : null
  if (!sandbox) return void res.status(401).type('text/plain').send('')
  if (sandbox.status === 'TERMINATED' || sandbox.status === 'ERROR') return void res.status(404).type('text/plain').send('')

  const path = String(req.query.path ?? '')
    .replace(/^\/+/, '')
    .replace(/\.git\/?$/, '')
  const repo = sandboxRepos(sandbox).find((r) => r.fullName.toLowerCase() === path.toLowerCase())
  // Only the sandbox's own repos.
  if (!repo) return void res.status(404).type('text/plain').send('')

  const client = req.query.client === 'gh' ? 'gh' : 'git'
  try {
    const policy = await sandboxAccess(sandbox.userId, sandbox.id)
    const access = await getRepoAccess(sandbox.userId, repo.fullName, client, policy)
    res.set('Cache-Control', 'no-store').type('text/plain').send(`username=x-access-token\npassword=${access.token}\n`)
  } catch (error) {
    console.warn('[sandbox-git] credential failed', {
      sandboxId: sandbox.id,
      fullName: repo.fullName,
      client,
      message: error instanceof Error ? error.message : 'Unknown error',
    })
    res.status(403).type('text/plain').send('')
  }
})
