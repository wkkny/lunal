import { createHash } from 'node:crypto'
import { Prisma, type Environment, type EnvironmentSnapshot } from '../generated/prisma/client.js'
import { decrypt, encrypt } from '../lib/crypto.js'
import { badRequest, conflict, notFoundError } from '../lib/http-error.js'
import { prisma } from '../lib/prisma.js'
import { githubAccessSchema, legacyAccess, type GithubAccess } from '../lib/github-access.js'
import { BRANCH_PATTERN, getRepoAccess, type RepoRef } from './github-service.js'
import { deleteProviderSnapshot } from './sandbox-service.js'

/*
 * Environments: one or more repos plus what it takes to work on them (a setup
 * script, an update script, env vars). New tasks pick an environment instead
 * of a repo.
 *
 * Each environment can have a snapshot per sandbox key, saved by the provider
 * in the user's own account, for new task sandboxes to start from. Env vars
 * are never in a snapshot: they're set on each sandbox when it starts.
 */

export const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** Repos one environment can hold. */
export const MAX_REPOS = 10

/**
 * Where a repo's own variables go: "owner/name" for the .env at its root, or
 * "owner/name#core/.env" for a file at that path in it (a monorepo's apps).
 * The path stays inside the repo: no leading slash, no "..", not under .git.
 */
const REPO_ENV_KEY = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})(?:#([A-Za-z0-9._/-]{1,200}))?$/

/** A repo's own variables key, split: the repo, and the file's path in it (".env" at the root). Null if it isn't one. */
export const splitRepoEnvKey = (key: string) => {
  const match = REPO_ENV_KEY.exec(key)
  if (!match) return null
  const path = match[2] ?? '.env'
  const segments = path.split('/')
  // Inside the repo: no empty segment (a leading, trailing or double slash), no "." or "..", nothing in .git.
  if (segments.some((segment) => !segment || segment === '.' || segment === '..') || segments[0] === '.git') return null
  return { repo: match[1]!, path }
}

/** The environment's repos, in order. */
export const environmentRepos = (environment: Pick<Environment, 'repos'>): RepoRef[] =>
  Array.isArray(environment.repos) ? (environment.repos as unknown as RepoRef[]) : []

type WithSnapshots = Environment & { snapshots: EnvironmentSnapshot[] }

const varsContext = (userId: string) => `environment-vars:${userId}`

/** The environment's env vars, decrypted. */
export const environmentVars = (environment: Environment): Record<string, string> =>
  environment.envVars ? (JSON.parse(decrypt(environment.envVars, varsContext(environment.userId))) as Record<string, string>) : {}

/** A repo's own scripts, run in its folder. */
export interface RepoScripts {
  setup: string
  update: string
  /** Run in a terminal each time a sandbox starts: a dev server and the like. */
  start: string
}

/**
 * Each repo's own scripts: "owner/name" runs at its root (./), "owner/name#core"
 * in that folder of it. Only places with a script.
 */
export const environmentRepoScripts = (environment: Pick<Environment, 'repoScripts'>): Record<string, RepoScripts> =>
  environment.repoScripts && typeof environment.repoScripts === 'object' && !Array.isArray(environment.repoScripts)
    ? Object.fromEntries(
        Object.entries(environment.repoScripts as Record<string, Partial<RepoScripts>>).map(([key, scripts]) => [
          key,
          { setup: scripts.setup ?? '', update: scripts.update ?? '', start: scripts.start ?? '' },
        ]),
      )
    : {}

/** Only the setup and update scripts of each repo: what a change to makes them run again (start scripts don't). */
export const repoSetupScripts = (environment: Pick<Environment, 'repoScripts'>) =>
  Object.fromEntries(
    Object.entries(environmentRepoScripts(environment))
      .filter(([, scripts]) => scripts.setup.trim() || scripts.update.trim())
      .map(([key, { setup, update }]) => [key, { setup, update }]),
  )

/** A repo's folder from a scripts key: '' for its root, else the path in it ("core"). Null if it isn't one. */
export const splitRepoFolderKey = (key: string) => {
  const split = splitRepoEnvKey(key)
  return split ? { repo: split.repo, folder: key.includes('#') ? split.path : '' } : null
}

/** Only repos in the environment, folders inside them, and only places with a script. */
const cleanRepoScripts = (repos: RepoRef[], next: Record<string, Partial<RepoScripts>>) => {
  const kept: Record<string, RepoScripts> = {}
  for (const [key, scripts] of Object.entries(next)) {
    const split = splitRepoFolderKey(key)
    if (!split) throw badRequest('invalid_script_folder', `${key} isn't a repo, or a folder in one.`)
    const fullName = repos.find((r) => r.fullName.toLowerCase() === split.repo.toLowerCase())?.fullName
    const setup = scripts.setup ?? ''
    const update = scripts.update ?? ''
    const start = scripts.start ?? ''
    if (fullName && (setup.trim() || update.trim() || start.trim())) kept[split.folder ? `${fullName}#${split.folder}` : fullName] = { setup, update, start }
  }
  return Object.keys(kept).length ? (kept as unknown as Prisma.InputJsonValue) : Prisma.DbNull
}

/** Each repo's own env vars (written to a .env file in its folder), decrypted. */
export const repoEnvironmentVars = (environment: Environment): Record<string, Record<string, string>> =>
  environment.repoEnvVars
    ? (JSON.parse(decrypt(environment.repoEnvVars, varsContext(environment.userId))) as Record<string, Record<string, string>>)
    : {}

/** Fingerprint of what a snapshot is built from. A change means it's out of date. */
const setupHash = (environment: Environment) => {
  const vars = environmentVars(environment)
  const sorted = Object.fromEntries(Object.keys(vars).sort().map((key) => [key, vars[key]]))
  return createHash('sha256')
    .update(
      JSON.stringify({
        repos: environmentRepos(environment),
        setup: environment.setupScript,
        repoScripts: repoSetupScripts(environment),
        vars: sorted,
        repoVars: repoEnvironmentVars(environment),
      }),
    )
    .digest('hex')
}

export const toEnvironmentDto = (environment: WithSnapshots) => {
  const hash = setupHash(environment)
  return {
    id: environment.id,
    name: environment.name,
    repos: environmentRepos(environment),
    setupScript: environment.setupScript,
    updateScript: environment.updateScript,
    startScript: environment.startScript,
    githubAccess: githubAccessSchema.safeParse(environment.githubAccess).data ?? legacyAccess,
    /** Tasks get a branch of their own; otherwise they work on the base branch itself. */
    newBranchPerTask: environment.newBranchPerTask,
    /** Each repo's own scripts, run in its folder: { "owner/name": { setup, update, start } }. */
    repoScripts: environmentRepoScripts(environment),
    /** Values stay on the server: they may be secrets. */
    envVarNames: Object.keys(environmentVars(environment)).sort(),
    /** Each repo's own variables, by name: { "owner/name": ["NAME", …] }. */
    repoEnvVarNames: Object.fromEntries(
      Object.entries(repoEnvironmentVars(environment)).map(([repo, vars]) => [repo, Object.keys(vars).sort()]),
    ),
    snapshots: environment.snapshots.map((snapshot) => ({
      credentialId: snapshot.credentialId,
      provider: snapshot.provider,
      status: snapshot.status,
      upToDate: snapshot.setupHash === hash,
      error: snapshot.error,
      log: snapshot.log,
      updatedAt: snapshot.updatedAt,
    })),
    createdAt: environment.createdAt,
    updatedAt: environment.updatedAt,
  }
}

export const listEnvironments = (userId: string) =>
  prisma.environment.findMany({ where: { userId }, include: { snapshots: true }, orderBy: { updatedAt: 'desc' } })

export const getEnvironment = async (userId: string, id: string) => {
  const environment = await prisma.environment.findFirst({ where: { id, userId }, include: { snapshots: true } })
  if (!environment) throw notFoundError('Environment not found.')
  return environment
}

export interface EnvironmentInput {
  name?: string
  repos?: RepoRef[]
  setupScript?: string
  updateScript?: string
  startScript?: string
  githubAccess?: GithubAccess
  newBranchPerTask?: boolean
  /** Replaces the env vars. A null value keeps that variable's saved value. */
  envVars?: Record<string, string | null>
  /** Replaces each repo's own scripts, by repo ("owner/name"). */
  repoScripts?: Record<string, Partial<RepoScripts>>
  /** Replaces each repo's own vars, by repo ("owner/name"). A null value keeps a saved one. */
  repoEnvVars?: Record<string, Record<string, string | null>>
}

/** Checks each repo's access and branch, and gives the repos' canonical names. */
const resolveRepos = async (userId: string, repos: RepoRef[]): Promise<RepoRef[]> => {
  if (!repos.length) throw badRequest('no_repos', 'Add a repository.')
  if (repos.length > MAX_REPOS) throw badRequest('too_many_repos', `An environment can have up to ${MAX_REPOS} repositories.`)
  const resolved: RepoRef[] = []
  for (const repo of repos) {
    if (repo.baseBranch && !BRANCH_PATTERN.test(repo.baseBranch)) {
      throw badRequest('invalid_branch', `Invalid branch name for ${repo.fullName}.`)
    }
    const access = await getRepoAccess(userId, repo.fullName, 'pull')
    if (resolved.some((r) => r.fullName === access.fullName)) {
      throw badRequest('duplicate_repo', `${access.fullName} is in the list twice.`)
    }
    resolved.push({ fullName: access.fullName, baseBranch: repo.baseBranch || null })
  }
  return resolved
}

const jsonRepos = (repos: RepoRef[]) => repos as unknown as Prisma.InputJsonValue

const nameTaken = (error: unknown) =>
  (error as { code?: string })?.code === 'P2002'
    ? conflict('environment_name_taken', 'You already have an environment with that name.')
    : error

const mergeVars = (next: Record<string, string | null>, saved: Record<string, string>) => {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(next)) {
    if (!ENV_VAR_NAME.test(key)) throw badRequest('invalid_env_var', `${key} isn't a valid variable name.`)
    const resolved = value ?? saved[key]
    if (resolved !== undefined) merged[key] = resolved
  }
  return merged
}

const encodeVars = (userId: string, next: Record<string, string | null>, saved: Record<string, string>) => {
  const merged = mergeVars(next, saved)
  return Object.keys(merged).length ? encrypt(JSON.stringify(merged), varsContext(userId)) : null
}


/** Each repo's vars, by file, only for repos in the environment (a repo taken out takes its vars with it). */
const encodeRepoVars = (
  userId: string,
  repos: RepoRef[],
  next: Record<string, Record<string, string | null>>,
  saved: Record<string, Record<string, string>>,
) => {
  const byRepo: Record<string, Record<string, string>> = {}
  for (const [key, vars] of Object.entries(next)) {
    const split = splitRepoEnvKey(key)
    if (!split) throw badRequest('invalid_env_file', `${key} isn't a repo, or a file path in one.`)
    const fullName = repos.find((r) => r.fullName.toLowerCase() === split.repo.toLowerCase())?.fullName
    if (!fullName) continue
    const canonical = split.path === '.env' ? fullName : `${fullName}#${split.path}`
    const merged = mergeVars(vars, saved[canonical] ?? {})
    if (Object.keys(merged).length) byRepo[canonical] = merged
  }
  return Object.keys(byRepo).length ? encrypt(JSON.stringify(byRepo), varsContext(userId)) : null
}

export const createEnvironment = async (userId: string, input: EnvironmentInput & { repos: RepoRef[] }) => {
  const repos = await resolveRepos(userId, input.repos)
  return prisma.environment
    .create({
      data: {
        userId,
        name: input.name?.trim() || repos.map((repo) => repo.fullName).join(', '),
        repos: jsonRepos(repos),
        setupScript: input.setupScript ?? '',
        updateScript: input.updateScript ?? '',
        startScript: input.startScript ?? '',
        githubAccess: input.githubAccess ?? legacyAccess,
        newBranchPerTask: input.newBranchPerTask ?? false,
        repoScripts: cleanRepoScripts(repos, input.repoScripts ?? {}),
        envVars: encodeVars(userId, input.envVars ?? {}, {}),
        repoEnvVars: encodeRepoVars(userId, repos, input.repoEnvVars ?? {}, {}),
      },
      include: { snapshots: true },
    })
    .catch((error: unknown) => {
      throw nameTaken(error)
    })
}

/** Saved snapshots stay, marked out of date when what they were built from changed. */
export const updateEnvironment = async (userId: string, id: string, input: EnvironmentInput) => {
  const environment = await getEnvironment(userId, id)
  const repos = input.repos && (await resolveRepos(userId, input.repos))
  return prisma.environment
    .update({
      where: { id },
      data: {
        ...(input.name !== undefined && { name: input.name.trim() || environment.name }),
        ...(repos && { repos: jsonRepos(repos) }),
        ...(input.setupScript !== undefined && { setupScript: input.setupScript }),
        ...(input.updateScript !== undefined && { updateScript: input.updateScript }),
        ...(input.startScript !== undefined && { startScript: input.startScript }),
        ...(input.githubAccess && { githubAccess: input.githubAccess }),
        ...(input.newBranchPerTask !== undefined && { newBranchPerTask: input.newBranchPerTask }),
        ...((input.repoScripts !== undefined || repos) && {
          repoScripts: cleanRepoScripts(repos ?? environmentRepos(environment), input.repoScripts ?? environmentRepoScripts(environment)),
        }),
        ...(input.envVars !== undefined && { envVars: encodeVars(userId, input.envVars, environmentVars(environment)) }),
        ...((input.repoEnvVars !== undefined || repos) && {
          repoEnvVars: encodeRepoVars(
            userId,
            repos ?? environmentRepos(environment),
            input.repoEnvVars ?? repoEnvironmentVars(environment),
            repoEnvironmentVars(environment),
          ),
        }),
      },
      include: { snapshots: true },
    })
    .catch((error: unknown) => {
      throw nameTaken(error)
    })
}

/** Deletes the environment and its snapshots. Its tasks keep working from their repos. */
export const deleteEnvironment = async (userId: string, id: string) => {
  const environment = await getEnvironment(userId, id)
  for (const snapshot of environment.snapshots) {
    if (!snapshot.externalId) continue
    await deleteProviderSnapshot(userId, snapshot.credentialId, snapshot.externalId).catch((error: unknown) =>
      console.warn('[environment]', id, 'snapshot delete failed:', error instanceof Error ? error.message : error),
    )
  }
  await prisma.environment.delete({ where: { id } })
}
