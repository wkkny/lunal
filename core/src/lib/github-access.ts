import { z } from 'zod'

const level = z.enum(['off', 'read', 'write'])
export const githubAccessSchema = z.object({
  contents: z.enum(['read', 'write']),
  issues: level,
  pull_requests: level,
})
export type GithubAccess = z.infer<typeof githubAccessSchema>
export const legacyAccess: GithubAccess = { contents: 'write', issues: 'off', pull_requests: 'write' }
export const readOnly: GithubAccess = { contents: 'read', issues: 'off', pull_requests: 'off' }

export function tokenPermissions(access: GithubAccess, canPush: boolean, purpose: 'pull' | 'push' | 'git' | 'gh') {
  const contents = purpose === 'pull' || !canPush ? 'read' : access.contents
  const permissions: Record<string, 'read' | 'write'> = { contents }
  if (purpose === 'gh') {
    for (const key of ['issues', 'pull_requests'] as const) {
      const level = access[key]
      if (level !== 'off') permissions[key] = canPush ? level : 'read'
    }
  }
  return permissions
}
