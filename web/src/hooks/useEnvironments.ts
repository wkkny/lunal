import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import api from '@/lib/api'

type AccessLevel = 'off' | 'read' | 'write'
type GithubAccess = { contents: 'read' | 'write'; issues: AccessLevel; pull_requests: AccessLevel }

export type SnapshotStatus = 'BUILDING' | 'READY' | 'FAILED'

/** The environment's saved machine for one sandbox key. */
export interface EnvironmentSnapshot {
  credentialId: string
  provider: string
  status: SnapshotStatus
  /** Built from the environment as it is now. */
  upToDate: boolean
  error: string | null
  /** End of the setup script's output. */
  log: string | null
  updatedAt: string
}

/** A repo and the branch to start from (null = its default). */
export interface EnvironmentRepo {
  fullName: string
  baseBranch: string | null
}

/** A repo's own scripts, run in its folder. `start` is missing on ones saved before it existed. */
export interface RepoScripts {
  setup: string
  update: string
  start?: string
}

export interface Environment {
  id: string
  name: string
  /** In order; each is cloned into its own folder. */
  repos: EnvironmentRepo[]
  setupScript: string
  updateScript: string
  /** Runs in a terminal each time a sandbox starts (dev servers). */
  startScript: string
  /** Each task gets a branch of its own; otherwise the agent works on the base branch and pushes straight to it. */
  githubAccess: GithubAccess
  newBranchPerTask: boolean
  /** Each repo's own scripts, run in its folder: { "owner/name": { setup, update, start } }. */
  repoScripts: Record<string, RepoScripts>
  /** Variable names; values come from /environments/:id/env-vars, when shown. */
  envVarNames: string[]
  /** Each repo's own variables (in a .env file in its folder), by "owner/name". */
  repoEnvVarNames: Record<string, string[]>
  snapshots: EnvironmentSnapshot[]
  createdAt: string
  updatedAt: string
}

export interface EnvironmentInput {
  name?: string
  repos?: EnvironmentRepo[]
  setupScript?: string
  updateScript?: string
  startScript?: string
  githubAccess?: GithubAccess
  newBranchPerTask?: boolean
  /** Replaces each repo's own scripts. */
  repoScripts?: Record<string, RepoScripts>
  /** Replaces the variables; null keeps a saved value. */
  envVars?: Record<string, string | null>
  /** Replaces each repo's own variables, by "owner/name"; null keeps a saved value. */
  repoEnvVars?: Record<string, Record<string, string | null>>
}

const LIST_KEY = ['environments'] as const
const itemKey = (id: string) => ['environment', id] as const

const building = (environment: Environment | undefined) => environment?.snapshots.some((s) => s.status === 'BUILDING')

/** The environment list's query, for reading it outside a component (the command palette). */
export const environmentsQuery = {
  queryKey: LIST_KEY,
  queryFn: async () => (await api.get('/environments')).data.data as Environment[],
}

export const useEnvironments = () =>
  useQuery({
    ...environmentsQuery,
    refetchInterval: (query) => (query.state.data?.some((e) => building(e)) ? 4000 : false),
  })

export const useEnvironment = (id: string | undefined) =>
  useQuery({
    queryKey: itemKey(id ?? ''),
    queryFn: async () => (await api.get(`/environments/${id}`)).data.data as Environment,
    enabled: !!id,
    // A build takes minutes: watch it.
    refetchInterval: (query) => (building(query.state.data) ? 3000 : false),
  })

const useStore = () => {
  const queryClient = useQueryClient()
  return (environment: Environment) => {
    queryClient.setQueryData(itemKey(environment.id), environment)
    queryClient.setQueryData<Environment[]>(LIST_KEY, (list) =>
      list ? [environment, ...list.filter((e) => e.id !== environment.id)] : list,
    )
  }
}

export const useCreateEnvironment = () => {
  const store = useStore()
  return useMutation({
    mutationFn: async (input: EnvironmentInput & { repos: EnvironmentRepo[] }) =>
      (await api.post('/environments', input, { timeout: 60_000 })).data.data as Environment,
    onSuccess: store,
  })
}

export const useUpdateEnvironment = (id: string) => {
  const store = useStore()
  return useMutation({
    mutationFn: async (input: EnvironmentInput) =>
      (await api.patch(`/environments/${id}`, input, { timeout: 60_000 })).data.data as Environment,
    onSuccess: store,
  })
}

export const useDeleteEnvironment = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`/environments/${id}`, { timeout: 120_000 })
    },
    // Gone at once; back if the server refuses.
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: LIST_KEY })
      const previous = queryClient.getQueryData<Environment[]>(LIST_KEY)
      queryClient.setQueryData<Environment[]>(LIST_KEY, (list) => list?.filter((e) => e.id !== id))
      return previous
    },
    onError: (_error, _id, previous) => queryClient.setQueryData(LIST_KEY, previous),
    onSuccess: (_, id) => queryClient.removeQueries({ queryKey: itemKey(id) }),
  })
}

/** Starts building the environment's saved machine for a sandbox key. */
export const useBuildEnvironment = (id: string) => {
  const store = useStore()
  return useMutation({
    mutationFn: async (credentialId: string) =>
      (await api.post(`/environments/${id}/build`, { credentialId })).data.data as Environment,
    onSuccess: store,
  })
}
