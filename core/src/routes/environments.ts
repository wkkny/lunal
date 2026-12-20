import { githubAccessSchema } from '../lib/github-access.js'
import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth.js'
import { BRANCH_PATTERN, REPO_PATTERN } from '../services/github-service.js'
import {
  createEnvironment,
  deleteEnvironment,
  ENV_VAR_NAME,
  splitRepoEnvKey,
  splitRepoFolderKey,
  environmentVars,
  repoEnvironmentVars,
  getEnvironment,
  listEnvironments,
  toEnvironmentDto,
  updateEnvironment,
  MAX_REPOS,
} from '../services/environment-service.js'

export const environmentsRouter = Router()
environmentsRouter.use(requireAuth)

const idParam = z.object({ id: z.string().min(1).max(64) })
const script = z.string().max(50_000)
const fields = {
  name: z.string().trim().max(80),
  repos: z
    .array(
      z.object({
        fullName: z.string().regex(REPO_PATTERN, 'Use the owner/name form.'),
        baseBranch: z.string().regex(BRANCH_PATTERN, 'Invalid branch name.').nullable(),
      }),
    )
    .min(1, 'Add a repository.')
    .max(MAX_REPOS, `Up to ${MAX_REPOS} repositories.`),
  setupScript: script,
  updateScript: script,
  startScript: script,
  githubAccess: githubAccessSchema,
  newBranchPerTask: z.boolean(),
  /** Each repo's own scripts: "owner/name" at its root, "owner/name#core" in that folder. */
  repoScripts: z.record(
    z.string().refine((key) => splitRepoFolderKey(key) !== null, 'Use owner/name, or owner/name#folder inside it.'),
    z.object({ setup: script.optional(), update: script.optional(), start: script.optional() }),
  ),
  /** null keeps a variable's saved value. */
  envVars: z
    .record(z.string().regex(ENV_VAR_NAME, 'Invalid variable name.'), z.string().max(32_000).nullable())
    .refine((vars) => Object.keys(vars).length <= 100, 'Up to 100 variables.'),
  /** Each repo's own variables, by "owner/name" (its root .env) or "owner/name#path/.env"; null keeps a saved value. */
  repoEnvVars: z
    .record(
      z.string().refine((key) => splitRepoEnvKey(key) !== null, 'Use owner/name, or owner/name#path/to/.env inside it.'),
      z.record(z.string().regex(ENV_VAR_NAME, 'Invalid variable name.'), z.string().max(32_000).nullable()),
    )
    .refine((byRepo) => Object.values(byRepo).reduce((n, vars) => n + Object.keys(vars).length, 0) <= 200, 'Up to 200 repo variables.'),
}

environmentsRouter.get('/', async (req, res) => {
  res.json({ data: (await listEnvironments(req.user!.id)).map(toEnvironmentDto) })
})

environmentsRouter.post('/', async (req, res) => {
  const body = z
    .object({
      repos: fields.repos,
      name: fields.name.optional(),
      setupScript: fields.setupScript.optional(),
      updateScript: fields.updateScript.optional(),
      startScript: fields.startScript.optional(),
      githubAccess: fields.githubAccess.optional(),
      newBranchPerTask: fields.newBranchPerTask.optional(),
      repoScripts: fields.repoScripts.optional(),
      envVars: fields.envVars.optional(),
      repoEnvVars: fields.repoEnvVars.optional(),
    })
    .parse(req.body)
  res.status(201).json({ data: toEnvironmentDto(await createEnvironment(req.user!.id, body)) })
})

environmentsRouter.get('/:id', async (req, res) => {
  const { id } = idParam.parse(req.params)
  res.json({ data: toEnvironmentDto(await getEnvironment(req.user!.id, id)) })
})

/** Its variables with their values, for the owner to see and edit. Never cached. */
environmentsRouter.get('/:id/env-vars', async (req, res) => {
  const { id } = idParam.parse(req.params)
  res.set('Cache-Control', 'no-store')
  const environment = await getEnvironment(req.user!.id, id)
  res.json({ data: { shared: environmentVars(environment), repos: repoEnvironmentVars(environment) } })
})

environmentsRouter.patch('/:id', async (req, res) => {
  const { id } = idParam.parse(req.params)
  const body = z
    .object({
      repos: fields.repos.optional(),
      name: fields.name.optional(),
      setupScript: fields.setupScript.optional(),
      updateScript: fields.updateScript.optional(),
      startScript: fields.startScript.optional(),
      githubAccess: fields.githubAccess.optional(),
      newBranchPerTask: fields.newBranchPerTask.optional(),
      repoScripts: fields.repoScripts.optional(),
      envVars: fields.envVars.optional(),
      repoEnvVars: fields.repoEnvVars.optional(),
    })
    .parse(req.body)
  res.json({ data: toEnvironmentDto(await updateEnvironment(req.user!.id, id, body)) })
})

environmentsRouter.delete('/:id', async (req, res) => {
  const { id } = idParam.parse(req.params)
  await deleteEnvironment(req.user!.id, id)
  res.status(204).end()
})
