import { resolveActiveAuth, type StoredSecretsView } from '../providers/auth'
import type { ProviderId } from '../providers/ids'
import { accessNeedsRefresh, refreshAccessToken } from '../providers/xai-oauth'
import type { SecretStore } from './secret-store'

export async function readProviderToken(input: {
  provider: ProviderId
  secrets: SecretStore
  secretView: () => Promise<StoredSecretsView>
  env: NodeJS.ProcessEnv
  now: number
  fetchImpl?: typeof fetch
}): Promise<string | null> {
  if (input.provider === 'xai-oauth') {
    const tokens = await input.secrets.readXaiOAuth()
    if (!tokens) return null
    if (!accessNeedsRefresh(tokens, input.now)) return tokens.accessToken
    const refreshed = await refreshAccessToken({
      tokens,
      fetchImpl: input.fetchImpl,
      now: input.now
    })
    await input.secrets.writeXaiOAuth(refreshed)
    return refreshed.accessToken
  }
  const auth = resolveActiveAuth({
    provider: input.provider,
    secrets: await input.secretView(),
    env: input.env
  })
  return auth?.token ?? null
}
