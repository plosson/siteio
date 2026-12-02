import { createHash } from "crypto"
import { getCliUser, loadConfig } from "../config/loader.ts"
import { ApiError, ConfigError } from "../utils/errors.ts"
import type {
  ApiResponse, SiteInfo, SiteUpgradeResult, SiteVersion, App, AppInfo, AppStatus, ContainerLogs, WithComposeWarnings, ShareGrantInfo, ShareGrantCreated, EditLinkCreated, AutoDeployMode, UserInfo, UserKeyInfo,
} from "../types.ts"

// Build an ApiError from a failed response, keeping the agent's message and
// machine-readable reason when the body is a JSON ApiResponse.
async function toApiError(response: Response): Promise<ApiError> {
  const text = await response.text()
  try {
    const json = JSON.parse(text) as ApiResponse<unknown>
    if (json.error) return new ApiError(json.error, response.status, json.reason)
  } catch {
    if (text) return new ApiError(text, response.status)
  }
  return new ApiError(`API error: ${response.status}`, response.status)
}

// Deploy archives bigger than this go up in parts of this size, which the agent
// reassembles: a proxy in front of it may cap request bodies (Cloudflare: 100 MB).
export const UPLOAD_PART_SIZE = 32 * 1024 * 1024
const PART_ATTEMPTS = 3

export interface DeploySiteOptions {
  expectedVersion?: number
  // Called as bytes reach the agent (chunked uploads only).
  onProgress?: (sentBytes: number, totalBytes: number) => void
  partSize?: number // override UPLOAD_PART_SIZE (tests)
}

// Headers every CLI call to the agent carries: the key, and who is calling.
// The user is percent-encoded: a header value can't hold a name like "张".
export function apiHeaders(apiKey: string): Record<string, string> {
  return { "X-API-Key": apiKey, "X-Siteio-User": encodeURIComponent(getCliUser()) }
}

export interface ClientOptions {
  apiUrl?: string
  apiKey?: string
}

export class SiteioClient {
  private apiUrl: string
  private apiKey: string

  constructor(options: ClientOptions = {}) {
    const config = loadConfig()
    this.apiUrl = options.apiUrl || config.apiUrl || ""
    this.apiKey = options.apiKey || config.apiKey || ""

    if (!this.apiUrl) {
      throw new ConfigError("API URL not configured. Run 'siteio login' first.")
    }
    if (!this.apiKey) {
      throw new ConfigError("API key not configured. Run 'siteio login' first.")
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Uint8Array | string | null,
    headers?: Record<string, string>
  ): Promise<T> {
    const url = `${this.apiUrl}${path}`
    const response = await fetch(url, {
      method,
      headers: {
        ...apiHeaders(this.apiKey),
        ...headers,
      },
      body,
    })

    if (!response.ok) throw await toApiError(response)

    return response.json() as Promise<T>
  }

  // Like request(), but returns the raw response bytes (for zip downloads).
  private async requestBytes(path: string): Promise<Uint8Array> {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method: "GET",
      headers: apiHeaders(this.apiKey),
    })

    if (!response.ok) throw await toApiError(response)

    return new Uint8Array(await response.arrayBuffer())
  }

  // Sites API

  // Deploy a site archive. A large archive is sent in parts and reassembled by
  // the agent; an agent too old for that gets the archive in one request.
  async deploySite(name: string, zipData: Uint8Array, opts: DeploySiteOptions = {}): Promise<SiteInfo> {
    const partSize = opts.partSize ?? UPLOAD_PART_SIZE
    if (zipData.length > partSize) {
      const info = await this.deploySiteInParts(name, zipData, partSize, opts)
      if (info) return info
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/zip",
      "Content-Length": String(zipData.length),
      ...this.expectedVersionHeader(opts.expectedVersion),
    }
    const response = await this.request<ApiResponse<SiteInfo>>("POST", `/sites/${name}`, zipData, headers)
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  // Chunked deploy. Returns null when the agent does not know the upload routes
  // (older than this CLI), so the caller falls back to a single request.
  private async deploySiteInParts(
    name: string,
    zipData: Uint8Array,
    partSize: number,
    opts: DeploySiteOptions
  ): Promise<SiteInfo | null> {
    const sha256 = createHash("sha256").update(zipData).digest("hex")
    let opened: ApiResponse<{ uploadId: string; partSize: number; parts: number }>
    try {
      opened = await this.request("POST", `/sites/${name}/uploads`,
        JSON.stringify({ size: zipData.length, partSize, sha256 }), { "Content-Type": "application/json" })
    } catch (err) {
      if (err instanceof ApiError && (err.statusCode === 404 || err.statusCode === 405)) return null
      throw err
    }
    const uploadId = opened.data?.uploadId
    if (!uploadId) throw new ApiError("Invalid response from server")
    const base = `/sites/${name}/uploads/${uploadId}`

    try {
      const parts = Math.ceil(zipData.length / partSize)
      for (let i = 0; i < parts; i++) {
        const part = zipData.subarray(i * partSize, Math.min((i + 1) * partSize, zipData.length))
        await this.putPart(`${base}/parts/${i}`, part)
        opts.onProgress?.(Math.min((i + 1) * partSize, zipData.length), zipData.length)
      }
    } catch (err) {
      await this.request("DELETE", base).catch(() => {}) // best effort: free the agent's disk now
      throw err
    }

    const response = await this.request<ApiResponse<SiteInfo>>("POST", `${base}/deploy`, null,
      this.expectedVersionHeader(opts.expectedVersion))
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  // One part, retried on network errors and 5xx answers (a 4xx is final).
  private async putPart(path: string, part: Uint8Array): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.request("PUT", path, part, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(part.length),
        })
        return
      } catch (err) {
        const retriable = !(err instanceof ApiError) || (err.statusCode !== undefined && err.statusCode >= 500)
        if (!retriable || attempt >= PART_ATTEMPTS) throw err
        await new Promise((r) => setTimeout(r, 500 * attempt))
      }
    }
  }

  private expectedVersionHeader(expectedVersion?: number): Record<string, string> {
    return expectedVersion === undefined ? {} : { "X-Expected-Version": String(expectedVersion) }
  }

  async listSites(): Promise<SiteInfo[]> {
    const response = await this.request<ApiResponse<SiteInfo[]>>("GET", "/sites")
    return response.data || []
  }

  async getSite(name: string): Promise<SiteInfo> {
    const response = await this.request<ApiResponse<SiteInfo>>("GET", `/sites/${name}`)
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async deleteSite(name: string): Promise<void> {
    await this.request<ApiResponse<{ deleted: boolean }>>("DELETE", `/sites/${name}`)
  }

  async downloadSite(name: string, version?: number): Promise<Uint8Array> {
    const query = version !== undefined ? `?version=${version}` : ""
    return this.requestBytes(`/sites/${name}/download${query}`)
  }

  async getSiteLogs(name: string, tail: number = 100): Promise<ContainerLogs> {
    const response = await this.request<ApiResponse<ContainerLogs>>("GET", `/sites/${name}/logs?tail=${tail}`)
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async getSiteAdmin(name: string): Promise<{ email: string; password: string; adminUrl: string }> {
    const response = await this.request<ApiResponse<{ email: string; password: string; adminUrl: string }>>("GET", `/sites/${name}/admin`)
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async getSiteHistory(name: string): Promise<SiteVersion[]> {
    const response = await this.request<ApiResponse<SiteVersion[]>>("GET", `/sites/${name}/history`)
    return response.data || []
  }

  async rollbackSite(name: string, version: number): Promise<SiteInfo> {
    const response = await this.request<ApiResponse<SiteInfo>>(
      "POST",
      `/sites/${name}/rollback`,
      JSON.stringify({ version }),
      { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async upgradeSite(name: string): Promise<SiteUpgradeResult> {
    const response = await this.request<ApiResponse<SiteUpgradeResult>>("POST", `/sites/${name}/upgrade`)
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async stopSite(name: string): Promise<SiteInfo> {
    const response = await this.request<ApiResponse<SiteInfo>>("POST", `/sites/${name}/stop`)
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async startSite(name: string): Promise<SiteInfo> {
    const response = await this.request<ApiResponse<SiteInfo>>("POST", `/sites/${name}/start`)
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async updateSiteDomains(name: string, domains: string[]): Promise<SiteInfo> {
    const response = await this.request<ApiResponse<SiteInfo>>(
      "PATCH",
      `/sites/${name}/domains`,
      JSON.stringify({ domains }),
      { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async updateSiteEnv(
    name: string,
    update: { env?: Record<string, string>; secrets?: Record<string, string>; unsetEnv?: string[] }
  ): Promise<SiteInfo> {
    const response = await this.request<ApiResponse<SiteInfo>>(
      "PATCH",
      `/sites/${name}/env`,
      JSON.stringify(update),
      { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async renameSite(name: string, newName: string): Promise<SiteInfo> {
    const response = await this.request<ApiResponse<SiteInfo>>(
      "PATCH",
      `/sites/${name}/rename`,
      JSON.stringify({ newSubdomain: newName }),
      { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  // Share links (MCP grants)

  async createGrant(
    site: string,
    opts: { allowBackend?: boolean; label?: string } = {}
  ): Promise<ShareGrantCreated> {
    const response = await this.request<ApiResponse<ShareGrantCreated>>(
      "POST",
      `/sites/${site}/grants`,
      JSON.stringify(opts),
      { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async listGrants(site: string): Promise<ShareGrantInfo[]> {
    const response = await this.request<ApiResponse<ShareGrantInfo[]>>("GET", `/sites/${site}/grants`)
    return response.data || []
  }

  async revokeGrant(site: string, id: string): Promise<void> {
    await this.request<ApiResponse<{ revoked: boolean }>>("DELETE", `/sites/${site}/grants/${id}`)
  }

  // Users (UserRoutes on the agent)
  async listUsers(): Promise<UserInfo[]> {
    const response = await this.request<ApiResponse<UserInfo[]>>("GET", "/users")
    return response.data || []
  }

  async createUser(input: { username: string; role?: string; tenant?: string; password?: string }): Promise<{ user: UserInfo; password?: string; generated: boolean }> {
    const response = await this.request<ApiResponse<{ user: UserInfo; password?: string; generated: boolean }>>(
      "POST", "/users", JSON.stringify(input), { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async deleteUser(username: string): Promise<void> {
    await this.request<ApiResponse<{ deleted: string }>>("DELETE", `/users/${encodeURIComponent(username)}`)
  }

  async resetUserPassword(username: string, password?: string): Promise<{ username: string; password?: string; generated: boolean }> {
    const response = await this.request<ApiResponse<{ username: string; password?: string; generated: boolean }>>(
      "POST", `/users/${encodeURIComponent(username)}/password`,
      JSON.stringify(password === undefined ? {} : { password }), { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async listMyKeys(): Promise<UserKeyInfo[]> {
    const response = await this.request<ApiResponse<UserKeyInfo[]>>("GET", "/me/keys")
    return response.data || []
  }

  async revokeMyKey(id: string): Promise<void> {
    await this.request<ApiResponse<{ revoked: boolean }>>("DELETE", `/me/keys/${encodeURIComponent(id)}`)
  }

  // In-site live editor links
  async createEditLink(site: string, opts: { label?: string } = {}): Promise<EditLinkCreated> {
    const response = await this.request<ApiResponse<EditLinkCreated>>(
      "POST",
      `/sites/${site}/edit-link`,
      JSON.stringify(opts),
      { "Content-Type": "application/json" }
    )
    if (!response.data) throw new ApiError("Invalid response from server")
    return response.data
  }

  async revokeEditLinks(site: string): Promise<number> {
    const response = await this.request<ApiResponse<{ revoked: number }>>("DELETE", `/sites/${site}/edit-link`)
    return response.data?.revoked ?? 0
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.request<ApiResponse<null>>("GET", "/health")
      return true
    } catch {
      return false
    }
  }

  // The agent's software version, or null for pre-merge agents whose /health
  // response carried no version. Used to fail fast before deploying with a
  // zip layout an old agent would extract literally.
  async getServerVersion(): Promise<string | null> {
    try {
      const response = await this.request<ApiResponse<{ status: string; version?: string }>>("GET", "/health")
      return response.data?.version ?? null
    } catch {
      return null
    }
  }

  // Apps API

  async createApp(config: {
    name: string
    image?: string
    git?: {
      repoUrl: string
      branch?: string
      dockerfile?: string
      context?: string
      token?: string
      autoDeploy?: AutoDeployMode
    }
    dockerfileContent?: string
    composeContent?: string
    envFileContent?: string
    composePath?: string
    primaryService?: string
    internalPort?: number
    env?: Record<string, string>
    secrets?: Record<string, string>
    volumes?: { name: string; mountPath: string }[]
    domains?: string[]
    restartPolicy?: string
  }): Promise<AppInfo & WithComposeWarnings> {
    const response = await this.request<ApiResponse<AppInfo & WithComposeWarnings>>(
      "POST",
      "/apps",
      JSON.stringify(config),
      { "Content-Type": "application/json" }
    )
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async listApps(): Promise<AppInfo[]> {
    const response = await this.request<ApiResponse<AppInfo[]>>("GET", "/apps")
    return response.data || []
  }

  async getApp(name: string): Promise<App> {
    const response = await this.request<ApiResponse<App>>("GET", `/apps/${name}`)
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async updateApp(
    name: string,
    updates: {
      env?: Record<string, string>
      secrets?: Record<string, string>
      unsetEnv?: string[]
      volumes?: { name: string; mountPath: string }[]
      domains?: string[]
      internalPort?: number
      restartPolicy?: string
      image?: string
      git?: { repoUrl?: string; branch?: string; dockerfile?: string; context?: string; token?: string; autoDeploy?: AutoDeployMode }
      composeContent?: string
      envFileContent?: string
      primaryService?: string
    }
  ): Promise<App & WithComposeWarnings> {
    const response = await this.request<ApiResponse<App & WithComposeWarnings>>(
      "PATCH",
      `/apps/${name}`,
      JSON.stringify(updates),
      { "Content-Type": "application/json" }
    )
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async deleteApp(name: string): Promise<void> {
    await this.request<ApiResponse<{ deleted: boolean }>>("DELETE", `/apps/${name}`)
  }

  async deployApp(
    name: string,
    options?: { noCache?: boolean; dockerfileContent?: string }
  ): Promise<AppInfo & WithComposeWarnings> {
    const queryParams = options?.noCache ? "?noCache=true" : ""
    const hasBody = options?.dockerfileContent !== undefined
    const response = await this.request<ApiResponse<AppInfo & WithComposeWarnings>>(
      "POST",
      `/apps/${name}/deploy${queryParams}`,
      hasBody ? JSON.stringify({ dockerfileContent: options!.dockerfileContent }) : undefined,
      hasBody ? { "Content-Type": "application/json" } : undefined
    )
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async stopApp(name: string): Promise<AppInfo> {
    const response = await this.request<ApiResponse<AppInfo>>("POST", `/apps/${name}/stop`)
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async restartApp(name: string): Promise<AppInfo> {
    const response = await this.request<ApiResponse<AppInfo>>("POST", `/apps/${name}/restart`)
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async startApp(name: string): Promise<AppInfo> {
    const response = await this.request<ApiResponse<AppInfo>>("POST", `/apps/${name}/start`)
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async getAppStatus(name: string): Promise<AppStatus> {
    const response = await this.request<ApiResponse<AppStatus>>("GET", `/apps/${name}/status`)
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

  async getAppLogs(
    name: string,
    opts: { tail?: number; service?: string; all?: boolean } = {}
  ): Promise<ContainerLogs> {
    const params = new URLSearchParams()
    params.set("tail", String(opts.tail ?? 100))
    if (opts.service) params.set("service", opts.service)
    if (opts.all) params.set("all", "true")
    const response = await this.request<ApiResponse<ContainerLogs>>(
      "GET",
      `/apps/${name}/logs?${params.toString()}`
    )
    if (!response.data) {
      throw new ApiError("Invalid response from server")
    }
    return response.data
  }

}
