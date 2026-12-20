import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { env } from '../config/env.js'
import { HttpError } from './http-error.js'

/**
 * Minimal GitHub App client: app JWTs, installation tokens, user OAuth.
 * Only what the repo flow needs, on plain fetch.
 */

const API = 'https://api.github.com'
const TIMEOUT_MS = 15_000
// GitHub rejects requests without a User-Agent. Generic on purpose.
const USER_AGENT = 'lunal-agent-platform'

export const githubConfigured = Boolean(env.GITHUB_APP_CLIENT_ID)

const config = () => {
  if (!env.GITHUB_APP_SLUG || !env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_CLIENT_SECRET || !env.GITHUB_APP_PRIVATE_KEY) {
    throw new HttpError(503, 'github_not_configured', 'GitHub is not configured on this server.')
  }
  return {
    slug: env.GITHUB_APP_SLUG,
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    callbackUrl: env.GITHUB_APP_CALLBACK_URL ?? `${env.WEB_ORIGINS[0]}/github/callback`,
  }
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'GitHubError'
  }
}

export const githubRequest = async <T>(
  path: string,
  token: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> => {
  const response = await fetch(`${API}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
      ...(options.body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { message?: string } | null
    throw new GitHubError(response.status, payload?.message ?? response.statusText)
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}

let signingKey: KeyObject | undefined

/** Short-lived JWT that authenticates as the app itself (10 minute max). */
const appJwt = () => {
  const { clientId, privateKey } = config()
  signingKey ??= createPrivateKey(privateKey)
  const now = Math.floor(Date.now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  // iat is backdated to tolerate clock drift, as GitHub recommends.
  const data = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: clientId })}`
  return `${data}.${sign('RSA-SHA256', Buffer.from(data), signingKey).toString('base64url')}`
}

export const getRepoInstallationId = async (owner: string, repo: string) =>
  (await githubRequest<{ id: number }>(`/repos/${owner}/${repo}/installation`, appJwt())).id

/**
 * Installation token scoped to one repository, valid for an hour. Used for
 * git and PR calls; never stored.
 */
export const createRepoToken = async (installationId: number, repo: string, permissions: Record<string, 'read' | 'write'>) =>
  (
    await githubRequest<{ token: string }>(`/app/installations/${installationId}/access_tokens`, appJwt(), {
      method: 'POST',
      body: {
        repositories: [repo],
        permissions,
      },
    })
  ).token

export interface UserTokenSet {
  accessToken: string
  /** Epoch ms. Absent when the app doesn't use expiring user tokens. */
  expiresAt?: number
  refreshToken?: string
}

const tokenRequest = async (params: Record<string, string>): Promise<UserTokenSet> => {
  const { clientId, clientSecret } = config()
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  // GitHub reports OAuth failures as 200 with an `error` field.
  const payload = (await response.json().catch(() => ({}))) as {
    access_token?: string
    expires_in?: number
    refresh_token?: string
    error?: string
    error_description?: string
  }
  if (!response.ok || !payload.access_token) {
    throw new GitHubError(response.ok ? 401 : response.status, payload.error_description ?? payload.error ?? 'OAuth failed')
  }
  return {
    accessToken: payload.access_token,
    expiresAt: payload.expires_in ? Date.now() + payload.expires_in * 1000 : undefined,
    refreshToken: payload.refresh_token,
  }
}

export const exchangeOAuthCode = (code: string) =>
  tokenRequest({ code, redirect_uri: config().callbackUrl })

export const refreshUserToken = (refreshToken: string) =>
  tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })

/** Revokes every token this app holds for the user. Best effort. */
export const revokeUserGrant = async (accessToken: string) => {
  const { clientId, clientSecret } = config()
  await fetch(`${API}/applications/${clientId}/grant`, {
    method: 'DELETE',
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ access_token: accessToken }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch(() => {})
}

export const authorizeUrl = (state: string) => {
  const { clientId, callbackUrl } = config()
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: callbackUrl, state })
  return `https://github.com/login/oauth/authorize?${params}`
}

export const installUrl = (state: string) =>
  `https://github.com/apps/${config().slug}/installations/new?${new URLSearchParams({ state })}`
