import { existsSync, mkdirSync, realpathSync } from "fs"
import { dirname, isAbsolute, join, resolve, sep } from "path"
import { createHash } from "node:crypto"
import { zipSync } from "fflate"
import { checkZipDeclared, InvalidZipError, safeUnzip, ZipLimitError, zipLimitsFor, type ZipLimits } from "./zip-limits.ts"
import type { AgentConfig, SiteInfo, App, AppInfo, AppServiceStatus, AppStatus, ContainerLogs, Site, ShareGrant, ChatConfigStatus, ChatEvent, ChatTarget, EditLinkCreated } from "../../types.ts"
import { SiteStorage } from "./storage.ts"
import { TraefikManager, accessLogPath } from "./traefik.ts"
import { ThumbnailManager } from "./thumbnails.ts"
import { AppStorage } from "./app-storage.ts"
import { GrantStore, isEditKind, type CreateGrantInput } from "./grant-store.ts"
import { StagingStore } from "./staging-store.ts"
import { ChatStore } from "./chat-store.ts"
import { ChatController, ChatBusyError, ChatUnavailableError } from "./chat/controller.ts"
import { mergeScopedDeploy } from "./deploy-merge.ts"
import { OAuthStore } from "./oauth-store.ts"
import { OAuthProvider } from "./oauth-provider.ts"
import { McpHandler } from "./mcp.ts"
import { DockerManager } from "./docker.ts"
import { Analytics, Pager, Ranking } from "./hooks.ts"
import { AnalyticsPump } from "./analytics/pump.ts"
import { AccessLogTailer } from "./analytics/tailer.ts"
import type { Resolved } from "./analytics/batch.ts"
import type { Runtime } from "./runtime.ts"
import { GitManager } from "./git.ts"
import { DockerfileStorage } from "./dockerfile-storage.ts"
import { ComposeStorage } from "./compose-storage.ts"
import { buildOverride } from "./compose-override.ts"
import { builtImages, composeWarnings, missingPrimaryService, type ComposeSpec } from "./compose.ts"
import { ADMIN_UI_HTML, CHAT_CORE_JS, EDITOR_SHELL_HTML, PICKER_JS } from "./ui/assets.ts"
import { POCKETBASE_VERSION, pocketbaseImage } from "../pocketbase-version.ts"
import { getVersion } from "../version.ts"
import { encodeToken } from "../../utils/token.ts"
import { loadAgentConfig, updateAgentConfig } from "../../config/agent.ts"
import { assertSafePublicUrl } from "../../utils/ssrf.ts"
import { SiteioError, ValidationError } from "../../utils/errors.ts"
import { hasLegacySites, migrateLegacySites } from "./legacy-migration.ts"
import { assertValidSiteEnvKeys, publicEnv, sameEnv, type EnvUpdate } from "./env.ts"
import { AUTO_DEPLOY_MODES, AutoDeployer, isAutoDeployMode, parseAutoDeployInterval, supportsAutoDeploy } from "./auto-deploy.ts"
import { UserStore } from "./user-store.ts"
import { SESSION_COOKIE, userFitsHost, type Auth } from "./auth.ts"
import { errorResponse, jsonResponse } from "./http.ts"
import { UserRoutes } from "./user-routes.ts"
import { requestIp } from "./request-ip.ts"
import { HOST_STATS_RANGES, HostStatsRecorder } from "./host-stats.ts"
import { UploadStore, type UploadMeta } from "./upload-store.ts"
import { TenantRegistry, assertValidNewName, newTenant, normalizeDomains, tenantServices, type Scope, type Caller } from "./tenants.ts"

// In-site live editor tuning. The code lives 30 min; the derived cookie session
// gets the same window (clamped to the code). The per-grant spend cap is a
// backstop against a runaway loop against the owner's LLM credential — generous
// in Phase 1 (owner-only) where the operator already holds god access.
const EDIT_CODE_TTL_MS = 30 * 60_000
const EDIT_SESSION_TTL_MS = 30 * 60_000
const EDIT_MAX_TURNS = 60
// HttpOnly cookie carrying the derived edit-session token, scoped to /_siteio so
// the framed site content (served at /) and its /api backend never receive it.
const EDIT_SESSION_COOKIE = "siteio_edit"

// The site API surface a tenant key may reach. A tenant reaches apps through
// TENANT_APP_ROUTE when Tenant.apps is set; chat, edit links and anything new
// stay operator-only unless listed here (or in MEMBER_EXTRA_ROUTE, for
// main-domain members).
const TENANT_ROUTE =
  /^\/(agent|sites|sites\/[a-z0-9-]+(\/(logs|admin|download|thumbnail|history|rollback|upgrade|domains|env|rename|stop|start|grants|grants\/grt_[a-z0-9]+|uploads|uploads\/upl_[a-f0-9]+|uploads\/upl_[a-f0-9]+\/(deploy|parts\/[0-9]+)))?)$/

// The app routes a tenant allowed to run apps (Tenant.apps) may reach.
const TENANT_APP_ROUTE = /^\/apps(\/[a-z0-9-]+(\/(deploy|stop|start|restart|logs|status|thumbnail))?)?$/

// What a main-domain member reaches beyond the tenant allowlist: the AI
// editor (chat and in-site edit links), which runs on the operator's LLM
// credential and is not offered to tenants.
const MEMBER_EXTRA_ROUTE = /^\/sites\/[a-z0-9-]+\/(chat|chat\/stop|edit-link)$/

const PLATFORM_PATHS_OFF = "Platform paths are off for this tenant"

// A tenant's volume is a plain name, which DockerManager keeps under
// volumes/<key>/<name>: never a host path, never a way out of that folder.
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// An app's env also reaches the host `docker` process that runs it (values
// stay out of argv), so a tenant can't set what steers that process.
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const TENANT_DENIED_ENV = ["PATH", "HOME", "NO_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]
const TENANT_DENIED_ENV_PREFIXES = ["LD_", "DYLD_", "DOCKER_", "BUILDKIT_", "SSL_", "GIT_"]

// Read one cookie value from a request's Cookie header (no external dep).
function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie")
  if (!header) return null
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq < 0) continue
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim())
      } catch {
        return null // a malformed value is no credential
      }
    }
  }
  return null
}

// Strictly shape an untrusted env update: string maps and a string array only.
// Anything else (including a client-sent `secretKeys`) is refused.
function parseEnvUpdate(raw: unknown): EnvUpdate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const { env, secrets, unsetEnv, ...rest } = raw as Record<string, unknown>
  if (Object.keys(rest).length > 0) return null
  const isMap = (v: unknown) =>
    v === undefined || (!!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string"))
  const isList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string"))
  if (!isMap(env) || !isMap(secrets) || !isList(unsetEnv)) return null
  return { env: env as EnvUpdate["env"], secrets: secrets as EnvUpdate["secrets"], unsetEnv: unsetEnv as string[] | undefined }
}

// Coerce an untrusted picker `target` from the request body into a bounded,
// well-typed ChatTarget. The framed page is untrusted (Phase 2 threat model), so
// we never trust its truncation — every string is re-capped here before it can
// reach the agent prompt, and unknown fields are dropped.
function sanitizeChatTarget(raw: unknown): ChatTarget | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const t = raw as Record<string, unknown>
  const kind = t.kind === "text" ? "text" : "element"
  const str = (v: unknown, max: number): string | undefined =>
    typeof v === "string" && v.length ? v.slice(0, max) : undefined
  const target: ChatTarget = { kind }
  const selector = str(t.selector, 300)
  const tag = str(t.tag, 40)
  const text = str(t.text, 500)
  const outerHTML = str(t.outerHTML, 800)
  if (selector) target.selector = selector
  if (tag) target.tag = tag
  if (text) target.text = text
  if (outerHTML) target.outerHTML = outerHTML
  if (t.styles && typeof t.styles === "object") {
    const styles: Record<string, string> = {}
    for (const [k, v] of Object.entries(t.styles as Record<string, unknown>)) {
      if (typeof v === "string" && Object.keys(styles).length < 12) styles[k.slice(0, 40)] = v.slice(0, 120)
    }
    if (Object.keys(styles).length) target.styles = styles
  }
  // Nothing usable to anchor on → treat as no target.
  if (!target.selector && !target.text && !target.outerHTML) return undefined
  return target
}

// Strip what a client must never see before returning an app over the API: the
// git token, and the value of every env var marked secret. Clients never need
// either — they can set/clear them via PATCH. `tokenSet` and `secretKeys` are
// surfaced so the CLI can show that something is stored without showing what.
function scrubApp(app: App): App
function scrubApp(app: AppInfo): AppInfo
function scrubApp(app: App | AppInfo): App | AppInfo {
  const scrubbed: App | AppInfo = { ...app }

  if ("env" in scrubbed && scrubbed.secretKeys?.length) {
    scrubbed.env = publicEnv(scrubbed)
  }

  if (scrubbed.git) {
    const { token, ...rest } = scrubbed.git
    scrubbed.git = { ...rest, tokenSet: !!token }
  }

  return scrubbed
}

// A deploy failure with the HTTP status the route should answer with.
export class DeployError extends SiteioError {
  constructor(
    message: string,
    public status: number
  ) {
    super(message, status < 500 ? "USER" : "SYSTEM")
    this.name = "DeployError"
  }
}

export class AgentServer {
  // Apps with a deploy in progress. One deploy per app at a time.
  private deploying = new Set<string>()
  private config: AgentConfig
  private storage: SiteStorage
  private appStorage: AppStorage
  private grants: GrantStore
  private users: UserStore
  private userRoutes: UserRoutes
  // Requests authenticated by a user key: their checked username (requestUser).
  private verifiedUsers = new WeakMap<Request, string>()
  private tenants: TenantRegistry
  private staging: StagingStore
  private chats: ChatStore
  private chatController: ChatController | null = null
  private oauth: OAuthStore
  private zipLimits: ZipLimits
  private oauthProvider: OAuthProvider
  private mcp: McpHandler
  private docker: Runtime
  private git: GitManager
  private dockerfiles: DockerfileStorage
  private compose: ComposeStorage
  private traefik: TraefikManager | null = null
  // Generates site card previews via an on-demand browserless container. Null in
  // test mode (skipTraefik) so tests never touch real Docker.
  private thumbnails: ThumbnailManager | null = null
  private server: ReturnType<typeof Bun.serve> | null = null
  private autoDeployer: AutoDeployer
  // Pages the operator on deploys/restarts; null unless PAGERIO_URL is set.
  private pager: Pager | null
  // Reports successful deploys to a ranking dashboard; null unless RANKING_URL is set.
  private ranking: Ranking | null
  // Sends pageviews + traffic from Traefik's access log; null unless ANALYTICS_URL is set.
  private analytics: AnalyticsPump | null = null
  // CPU, memory, disk and load of this server, sampled once a minute.
  private hostStats: HostStatsRecorder
  // Deploy archives received in parts (chunked upload), reassembled before deploying.
  private uploads: UploadStore

  constructor(
    config: AgentConfig,
    runtime?: Runtime,
    hooks?: { fetchAsset?: (url: string) => Promise<Uint8Array>; chatExecutor?: import("./chat/executor.ts").ChatExecutor }
  ) {
    this.config = config
    this.tenants = new TenantRegistry(config.domain, config.tenants ?? [])
    this.zipLimits = zipLimitsFor(config)
    this.storage = new SiteStorage(config.dataDir, this.zipLimits)
    this.appStorage = new AppStorage(config.dataDir)
    this.grants = new GrantStore(config.dataDir)
    this.users = new UserStore(config.dataDir)
    this.userRoutes = new UserRoutes(this.users, this.tenants)
    this.staging = new StagingStore(config.dataDir)
    this.uploads = new UploadStore(config.dataDir)
    this.chats = new ChatStore(config.dataDir)
    this.oauth = new OAuthStore(config.dataDir)
    this.docker = runtime ?? new DockerManager(config.dataDir)
    this.git = new GitManager(config.dataDir)
    this.dockerfiles = new DockerfileStorage(config.dataDir)
    this.compose = new ComposeStorage(config.dataDir)
    this.pager = config.pagerUrl ? new Pager(config.pagerUrl) : null
    this.ranking = config.rankingUrl ? new Ranking(config.rankingUrl) : null
    this.oauthProvider = new OAuthProvider({
      grants: this.grants,
      oauth: this.oauth,
      sites: this.storage,
      hosts: this.tenants,
    })
    this.mcp = new McpHandler({
      grants: this.grants,
      staging: this.staging,
      sites: this.storage,
      oauth: this.oauth,
      hosts: this.tenants,
      deploy: (siteName, zipData, deployedBy, message) => this.deploySiteViaGrant(siteName, zipData, deployedBy, message),
      fetchAsset: hooks?.fetchAsset ?? ((url) => this.fetchExternalAsset(url)),
    })

    // AI site-chat editor — only wired when an LLM credential is configured.
    if (config.chat) {
      this.chatController = new ChatController({
        chat: config.chat,
        sites: this.storage,
        chats: this.chats,
        dataDir: config.dataDir,
        domain: config.domain,
        deploy: (siteName, zipData, deployedBy, message) =>
          this.deploySiteViaGrant(siteName, zipData, deployedBy, message),
        executor: hooks?.chatExecutor,
      })
    }

    if (!config.skipTraefik) {
      this.traefik = new TraefikManager({
        dataDir: config.dataDir,
        domain: config.domain,
        email: config.email,
        httpPort: config.httpPort,
        httpsPort: config.httpsPort,
        fileServerPort: config.port || 3000,
        apiHosts: this.tenants.apiHosts(),
        platformOffDomains: this.tenants.platformOffDomains(),
        acme: config.acme,
        accessLog: !!config.analyticsUrl,
      })
      this.thumbnails = new ThumbnailManager(config.dataDir)
    }

    this.hostStats = new HostStatsRecorder(config.dataDir, (line) => console.log(`> ${line}`))

    if (config.analyticsUrl) {
      const hook = new Analytics(config.analyticsUrl)
      this.analytics = new AnalyticsPump({
        agent: config.domain,
        tailer: new AccessLogTailer({
          path: accessLogPath(config.dataDir),
          reopen: () => this.traefik?.reopenAccessLog(),
          log: (line) => console.log(`> ${line}`),
        }),
        resolve: (key) => this.resolveAnalyticsKey(key),
        send: (batch) => hook.send(batch),
        log: (line) => console.log(`> ${line}`),
      })
    }

    this.autoDeployer = new AutoDeployer(
      {
        listApps: () => this.appStorage.list(),
        getApp: (name) => this.appStorage.get(name),
        updateApp: (name, patch) => {
          this.appStorage.update(name, patch)
        },
        lsRemote: (url, patterns, token) => this.git.lsRemote(url, patterns, token),
        deploy: async (name, ref) => {
          const app = this.appStorage.get(name)
          if (app?.status === "stopped") throw new DeployError(this.stoppedMessage("app", name, null), 409)
          if (app?.compose) await this.deployComposeApp(app, { ref })
          else await this.deployContainerApp(name, { ref })
        },
        isDeploying: (name) => this.isDeploying(name),
        log: (line) => console.log(`> ${line}`),
        now: () => Date.now(),
        random: () => Math.random(),
      },
      (config.autoDeployInterval ?? parseAutoDeployInterval(undefined)) * 1000
    )
  }

  private json<T>(data: T, status = 200): Response {
    return jsonResponse(data, status)
  }

  // Who a request comes from: the username of a user key (checked), else
  // X-Siteio-User (percent-encoded) or the X-Deployed-By older CLIs sent on
  // site deploys, which are self-declared and never checked.
  private requestUser(req: Request): string | undefined {
    const verified = this.verifiedUsers.get(req)
    if (verified) return verified
    const raw = req.headers.get("X-Siteio-User")
    if (!raw) return req.headers.get("X-Deployed-By") || undefined
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }

  // `reason` is an optional machine-readable code (e.g. the editor shell maps it
  // to a client-friendly terminal state instead of the admin login flow).
  private error(message: string, status = 400, reason?: string): Response {
    return errorResponse(message, status, reason)
  }

  // Resolve who is calling. The god API key grants full access on the primary
  // API host; a tenant key grants that tenant's sites, only on its own API
  // host; a share-grant token (sent as X-API-Key by a scoped CLI login) grants
  // a narrow, per-site scope enforced in handleScopedRequest; a user key
  // (usr_) grants what its user's role allows, only on the API host of the
  // user's scope. `scope` is the scope of the host the request arrived on.
  private authenticate(req: Request, scope: Scope): Auth | null {
    const key = req.headers.get("X-API-Key") || ""
    if (!key) {
      // The admin UI's session cookie, only with X-Siteio-UI: a page on one of
      // this server's own sites is same-site with the API host, so SameSite
      // alone would let it send the cookie. It can't add this header without
      // a preflight, and the API host answers none (no CORS headers).
      const secret = readCookie(req, SESSION_COOKIE)
      if (!secret || req.headers.get("X-Siteio-UI") !== "1") return null
      const hit = this.users.resolveKey(secret)
      return hit && hit.key.kind === "session" && userFitsHost(hit.user, scope) ? { kind: "user", ...hit } : null
    }
    // A user's CLI key, only on the API host of the user's scope. Session
    // secrets go in the cookie, never in this header.
    if (key.startsWith("usr_")) {
      const hit = this.users.resolveKey(key)
      return hit && hit.key.kind === "machine" && userFitsHost(hit.user, scope) ? { kind: "user", ...hit } : null
    }
    if (key === this.config.apiKey) return scope ? null : { kind: "god" }
    const tenant = this.tenants.findByApiKey(key)
    if (tenant) return tenant.domain === scope?.domain ? { kind: "tenant", tenant } : null
    // A raw share code (grant token), as sent by a scoped CLI login.
    const grant = this.grants.resolveByToken(key)
    if (grant) return { kind: "grant", grant }
    return null
  }

  private async handleRequest(req: Request, peer = "127.0.0.1"): Promise<Response> {
    const url = new URL(req.url)
    let path = url.pathname
    const host = req.headers.get("host") || ""
    const hostWithoutPort = host.split(":")[0] || ""

    // The MCP surface (`/mcp`, full web-file editing tools) + its per-site OAuth
    // authorization server, served under the SITE host (`<site>.<domain>`) —
    // never under api.<domain> and never behind the god key. Traefik forwards
    // `/mcp/*` and the oauth `.well-known/*` here, so this runs BEFORE the
    // api-host gate. Authenticated by an OAuth bearer → grant for this site.
    const isMcpSurface =
      path === "/mcp" || path.startsWith("/mcp/") ||
      path.startsWith("/.well-known/oauth-")
    if (isMcpSurface) {
      const ctx = this.liveHostContext(host)
      if (!ctx) return this.error("Not found", 404)
      if (req.method === "OPTIONS") return this.oauthProvider.preflight()

      // Protected-resource metadata (RFC 9728). The bare path and the /mcp
      // suffix both resolve to the MCP resource.
      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
        return this.oauthProvider.protectedResourceMetadata(ctx)
      }
      if (
        path === "/.well-known/oauth-authorization-server" ||
        path === "/.well-known/oauth-authorization-server/mcp"
      ) {
        return this.oauthProvider.authorizationServerMetadata(ctx)
      }
      if (path === "/mcp/oauth/register" && req.method === "POST") return this.oauthProvider.handleRegister(req)
      if (path === "/mcp/oauth/authorize") {
        if (req.method === "GET") return this.oauthProvider.handleAuthorizeGet(url, ctx)
        if (req.method === "POST") return this.oauthProvider.handleAuthorizePost(req, ctx)
      }
      if (path === "/mcp/oauth/token" && req.method === "POST") return this.oauthProvider.handleToken(req, ctx)
      // Out-of-band asset upload: authorized by the ticket in the path (not the
      // OAuth bearer), so curl / the user can PUT a local file straight into
      // staging. See McpHandler.handleAssetUpload / create_asset_upload.
      if (path.startsWith("/mcp/upload/")) {
        return this.mcp.handleAssetUpload(req, ctx, path.slice("/mcp/upload/".length))
      }
      if (path === "/mcp") return this.mcp.handle(req, ctx)

      return this.error("Not found", 404)
    }

    // Scoped-CLI REST channel, served under the SITE host so api.<domain> stays
    // hidden. Traefik routes `<site>.<domain>/_siteio/*` here. The standard
    // siteio CLI reaches it by logging in with a scoped token whose URL is
    // `https://<site>.<domain>/_siteio` — it then appends /sites/... etc. as
    // usual. Authenticated by a share code (grant token) as X-API-Key.
    if (path === "/_siteio" || path.startsWith("/_siteio/")) {
      const ctx = this.liveHostContext(host)
      if (!ctx) return this.error("Not found", 404)
      const rest = path.slice("/_siteio".length) || "/"
      // Health is unauthenticated (CLI version-skew probe), like /health.
      if (rest === "/health" && req.method === "GET") {
        return this.json({ status: "ok", version: getVersion() })
      }

      // In-site live editor — two unauthenticated exact-match carve-outs (the
      // one-time code IS the credential; the shell is inert until the user acts):
      //   GET  /_siteio/edit          → the editor shell (HTML), served inert
      //   POST /_siteio/edit/session  → exchange a code for a cookie session
      if (rest === "/edit" && req.method === "GET") {
        return this.serveEditorShell(ctx.site)
      }
      if (rest === "/edit/session" && req.method === "POST") {
        return this.handleEditSessionExchange(ctx.site, req)
      }

      // Cookie session (the editor widget) authenticates in addition to a raw
      // share code sent as X-API-Key.
      const auth = this.authenticate(req, ctx.scope) ?? this.authenticateEditCookie(req)
      if (!auth) return this.error("Unauthorized", 401)
      if (auth.kind !== "grant") {
        return this.error("The management API is not available here; use a share code", 403)
      }
      if (auth.grant.site !== ctx.site) {
        return this.error("This share code is not valid for that site", 403)
      }
      return this.handleScopedRequest(auth.grant, rest, req, ctx.scope)
    }

    // Check if this is an API request (api.domain)
    // API requests arrive on api.<base> of the primary domain or a tenant
    // (or localhost, for on-box CLI and tests, which act as the primary domain).
    const apiScope = hostWithoutPort === "localhost" || hostWithoutPort === "127.0.0.1"
      ? null
      : this.tenants.apiScope(hostWithoutPort)

    if (apiScope === undefined) {
      // Non-API requests are routed by Traefik straight to the containers.
      // In test mode (skipTraefik), return 404
      return this.error("Not found - requests should go through Traefik", 404)
    }

    // API routes - require authentication (except health)

    // Health check (no auth required). `version` lets clients detect agents
    // too old for the current zip layout (pre-merge agents omit it).
    if (path === "/health" && req.method === "GET") {
      return this.json({ status: "ok", version: getVersion() })
    }

    // The admin page is served via the Bun.serve routes map. Any /ui/* path
    // (such as the old /ui/ui.js) is not found — 404 without requiring auth.
    if (path === "/ui" || path.startsWith("/ui/")) {
      return this.error("Not found", 404)
    }

    // Password login for the admin UI (unauthenticated, rate-limited).
    if (path === "/auth/login" && req.method === "POST") {
      return this.userRoutes.login(req, apiScope, requestIp(req, peer))
    }

    // All other routes require auth
    const auth = this.authenticate(req, apiScope)
    if (!auth) {
      return this.error("Unauthorized", 401)
    }

    // Deprecated alias kept for pre-merge CLIs: /pockets/* is /sites/*.
    if (path === "/pockets" || path.startsWith("/pockets/")) {
      path = path.replace(/^\/pockets/, "/sites")
    }

    // Scoped share-code credentials get a narrow per-site surface (download +
    // deploy their own site); everything else is 403. The god key falls through
    // to the full route table below.
    if (auth.kind === "grant") {
      return this.handleScopedRequest(auth.grant, path, req, apiScope)
    }

    // The caller: its scope (names in paths are as it sees them, and storage
    // works on keys, see tenants.ts) and whether it is the operator.
    if (auth.kind === "user") this.verifiedUsers.set(req, auth.user.username)

    // Own account and user management, for every kind of key (not the allowlist's business).
    const userRoute = await this.userRoutes.handle(path, req, auth, () => requestIp(req, peer))
    if (userRoute) return userRoute

    const caller: Caller =
      auth.kind === "tenant" ? { scope: auth.tenant, admin: false }
      : auth.kind === "user" ? { scope: apiScope, admin: auth.user.role === "admin" }
      : { scope: null, admin: true }
    const scope = caller.scope
    if (!caller.admin) {
      const isApps = path === "/apps" || path.startsWith("/apps/")
      if (scope && isApps && !scope.apps) return this.error("Apps are disabled on this agent", 403)
      const allowed = isApps
        ? TENANT_APP_ROUTE.test(path)
        : TENANT_ROUTE.test(path) || (!scope && MEMBER_EXTRA_ROUTE.test(path))
      if (path.includes("--") || !allowed) return this.error("Not found", 404)
      // A name that is no valid label can't exist in a tenant: 404, never a throw.
      const named = path.match(/^\/(sites|apps)\/([a-z0-9-]+)/)
      if (named && !this.tenants.resolve(named[2]!, scope)) {
        return this.error(named[1] === "apps" ? "App not found" : "Site not found", 404)
      }
    }
    const k = (name: string) => this.tenants.keyFor(name, scope)

    // GET /agent - sanitized agent settings (a tenant gets a view of its own scope)
    if (path === "/agent" && req.method === "GET") {
      return this.handleGetAgentInfo(caller)
    }

    // GET /stats?range=1h|24h|7d - CPU, memory, disk and load history of this
    // server (admin only: not in TENANT_ROUTE)
    if (path === "/stats" && req.method === "GET") {
      const range = url.searchParams.get("range") || "24h"
      if (!Object.hasOwn(HOST_STATS_RANGES, range)) {
        return this.error("Invalid range: use 1h, 24h or 7d", 400)
      }
      try {
        return this.json(this.hostStats.stats(range as keyof typeof HOST_STATS_RANGES))
      } catch (err) {
        return this.error(`Could not read host stats: ${err instanceof Error ? err.message : String(err)}`, 500)
      }
    }

    // POST /tenants - add a tenant domain (god key only: not in TENANT_ROUTE)
    if (path === "/tenants" && req.method === "POST") {
      return this.handleAddTenant(req)
    }

    // GET /tenants, DELETE /tenants/:domain - list and remove tenants (god key
    // or admin only: not in TENANT_ROUTE)
    if (path === "/tenants" && req.method === "GET") {
      return this.handleListTenants()
    }
    const tenantPath = path.match(/^\/tenants\/([^/]+)$/)
    if (tenantPath && req.method === "DELETE") {
      let domain: string
      try {
        domain = decodeURIComponent(tenantPath[1]!)
      } catch {
        return this.error("Invalid tenant domain", 400)
      }
      return this.handleRemoveTenant(domain)
    }

    // GET /sites - list all sites
    if (path === "/sites" && req.method === "GET") {
      return this.handleListSites(caller)
    }

    // POST /sites/:name - deploy (create-or-update) a site
    const siteMatch = path.match(/^\/sites\/([a-z0-9-]+)$/)
    if (siteMatch) {
      const siteName = k(siteMatch[1]!)
      if (req.method === "POST") return this.handleDeploySite(siteName, req, scope)
      if (req.method === "GET") return this.handleGetSite(siteName, scope, true)
      if (req.method === "DELETE") return this.handleDeleteSite(siteName)
    }

    // Chunked deploy upload: POST /sites/:name/uploads opens it, PUT
    // .../uploads/:id/parts/:n sends each part, POST .../uploads/:id/deploy
    // reassembles and deploys, DELETE .../uploads/:id abandons it.
    const uploadRoute = this.matchUploadRoute(path)
    if (uploadRoute) {
      const siteName = k(uploadRoute.site)
      return this.handleUploadRoute(uploadRoute, req, siteName, undefined, (zip) => this.deploySiteZip(siteName, zip, req, scope))
    }

    // GET /sites/:name/logs
    const siteLogsMatch = path.match(/^\/sites\/([a-z0-9-]+)\/logs$/)
    if (siteLogsMatch && req.method === "GET") {
      return this.handleGetSiteLogs(k(siteLogsMatch[1]!), url, scope)
    }

    // GET /sites/:name/admin - reveal superuser credentials
    const siteAdminMatch = path.match(/^\/sites\/([a-z0-9-]+)\/admin$/)
    if (siteAdminMatch && req.method === "GET") {
      return this.handleGetSiteAdmin(k(siteAdminMatch[1]!))
    }

    // GET /sites/:name/download[?version=N] - download site code as zip
    const siteDownloadMatch = path.match(/^\/sites\/([a-z0-9-]+)\/download$/)
    if (siteDownloadMatch && req.method === "GET") {
      return this.handleDownloadSite(k(siteDownloadMatch[1]!), url.searchParams.get("version"), scope)
    }

    // /sites/:name/thumbnail - GET the card preview image, POST to regenerate it
    const siteThumbMatch = path.match(/^\/sites\/([a-z0-9-]+)\/thumbnail$/)
    if (siteThumbMatch) {
      const thumbName = k(siteThumbMatch[1]!)
      if (req.method === "GET") return this.handleGetThumbnail(thumbName)
      if (req.method === "POST") return this.handleRefreshSiteThumbnail(thumbName)
    }

    // GET /sites/:name/history - code version history
    const siteHistoryMatch = path.match(/^\/sites\/([a-z0-9-]+)\/history$/)
    if (siteHistoryMatch && req.method === "GET") {
      return this.handleGetSiteHistory(k(siteHistoryMatch[1]!))
    }

    // POST /sites/:name/rollback - restore a previous code version
    const siteRollbackMatch = path.match(/^\/sites\/([a-z0-9-]+)\/rollback$/)
    if (siteRollbackMatch && req.method === "POST") {
      return this.handleRollbackSite(k(siteRollbackMatch[1]!), req, scope)
    }

    // POST /sites/:name/upgrade - move the site to this agent's PocketBase version
    const siteUpgradeMatch = path.match(/^\/sites\/([a-z0-9-]+)\/upgrade$/)
    if (siteUpgradeMatch && req.method === "POST") {
      return this.handleUpgradeSite(k(siteUpgradeMatch[1]!), scope)
    }

    // POST /sites/:name/stop - take the site offline (container removed, data kept)
    const siteStopMatch = path.match(/^\/sites\/([a-z0-9-]+)\/stop$/)
    if (siteStopMatch && req.method === "POST") {
      return this.handleStopSite(k(siteStopMatch[1]!), req, scope)
    }

    // POST /sites/:name/start - bring a stopped site back
    const siteStartMatch = path.match(/^\/sites\/([a-z0-9-]+)\/start$/)
    if (siteStartMatch && req.method === "POST") {
      return this.handleStartSite(k(siteStartMatch[1]!), req, scope)
    }

    // /sites/:name/chat - AI editor: GET history+status, POST a turn (SSE),
    // DELETE clears history.
    const siteChatMatch = path.match(/^\/sites\/([a-z0-9-]+)\/chat$/)
    if (siteChatMatch) {
      const chatName = k(siteChatMatch[1]!)
      if (req.method === "GET") return this.handleGetSiteChat(chatName)
      if (req.method === "POST") return this.handleSiteChat(chatName, req)
      if (req.method === "DELETE") return this.handleClearSiteChat(chatName)
    }

    // POST /sites/:name/chat/stop - abort the in-flight chat turn for a site
    const siteChatStopMatch = path.match(/^\/sites\/([a-z0-9-]+)\/chat\/stop$/)
    if (siteChatStopMatch && req.method === "POST") {
      return this.handleStopSiteChat(k(siteChatStopMatch[1]!))
    }

    // PATCH /sites/:name/domains - replace custom domains
    const siteDomainsMatch = path.match(/^\/sites\/([a-z0-9-]+)\/domains$/)
    if (siteDomainsMatch && req.method === "PATCH") {
      return this.handleUpdateSiteDomains(k(siteDomainsMatch[1]!), req, caller)
    }

    // PATCH /sites/:name/env - set, mark secret or unset env vars
    const siteEnvMatch = path.match(/^\/sites\/([a-z0-9-]+)\/env$/)
    if (siteEnvMatch && req.method === "PATCH") {
      return this.handleUpdateSiteEnv(k(siteEnvMatch[1]!), req, scope)
    }

    // PATCH /sites/:name/rename - rename a site
    const siteRenameMatch = path.match(/^\/sites\/([a-z0-9-]+)\/rename$/)
    if (siteRenameMatch && req.method === "PATCH") {
      return this.handleRenameSite(k(siteRenameMatch[1]!), req, scope)
    }

    // /sites/:name/edit-link - mint (POST) or revoke (DELETE) an in-site live
    // editor link. Operator and main-domain members (MEMBER_EXTRA_ROUTE); the
    // minted link is owner-only in Phase 1.
    const siteEditLinkMatch = path.match(/^\/sites\/([a-z0-9-]+)\/edit-link$/)
    if (siteEditLinkMatch) {
      const editName = k(siteEditLinkMatch[1]!)
      if (req.method === "POST") return this.handleCreateEditLink(editName, req)
      if (req.method === "DELETE") return this.handleRevokeEditLinks(editName)
    }

    // /sites/:name/grants - manage MCP share links for a site
    const siteGrantsMatch = path.match(/^\/sites\/([a-z0-9-]+)\/grants$/)
    if (siteGrantsMatch) {
      const siteName = k(siteGrantsMatch[1]!)
      if (req.method === "POST") return this.handleCreateGrant(siteName, req, scope)
      if (req.method === "GET") return this.handleListGrants(siteName, scope)
    }

    // DELETE /sites/:name/grants/:id - revoke a share link
    const siteGrantMatch = path.match(/^\/sites\/([a-z0-9-]+)\/grants\/(grt_[a-z0-9]+)$/)
    if (siteGrantMatch && req.method === "DELETE") {
      return this.handleRevokeGrant(k(siteGrantMatch[1]!), siteGrantMatch[2]!)
    }

    // Apps can be disabled at the agent level (e.g. hosts that should only
    // allow sites). When off, the entire /apps/* surface is unavailable.
    // Gate on `=== false` so an unset flag (older configs, tests) means enabled.
    if (this.config.appsEnabled === false && (path === "/apps" || path.startsWith("/apps/"))) {
      return this.error("Apps are disabled on this agent", 403)
    }

    // GET /apps - list all apps
    if (path === "/apps" && req.method === "GET") {
      return await this.handleListApps(caller)
    }

    // POST /apps - create app
    if (path === "/apps" && req.method === "POST") {
      return this.handleCreateApp(req, caller)
    }

    // App routes with name parameter
    const appMatch = path.match(/^\/apps\/([a-z0-9-]+)$/)
    if (appMatch) {
      const appName = k(appMatch[1]!)
      // GET /apps/:name - get app details
      if (req.method === "GET") {
        return this.handleGetApp(appName, scope)
      }
      // PATCH /apps/:name - update app
      if (req.method === "PATCH") {
        return this.handleUpdateApp(appName, req, caller)
      }
      // DELETE /apps/:name - delete app
      if (req.method === "DELETE") {
        return this.handleDeleteApp(appName)
      }
    }

    // POST /apps/:name/deploy - deploy app
    const appDeployMatch = path.match(/^\/apps\/([a-z0-9-]+)\/deploy$/)
    if (appDeployMatch && req.method === "POST") {
      return this.handleDeployApp(k(appDeployMatch[1]!), url, req, scope)
    }

    // POST /apps/:name/stop - take the app offline (containers stopped and kept, restart policy off)
    const appStopMatch = path.match(/^\/apps\/([a-z0-9-]+)\/stop$/)
    if (appStopMatch && req.method === "POST") {
      return this.handleStopApp(k(appStopMatch[1]!), req, scope)
    }

    // POST /apps/:name/start - bring a stopped app back
    const appStartMatch = path.match(/^\/apps\/([a-z0-9-]+)\/start$/)
    if (appStartMatch && req.method === "POST") {
      return this.handleStartApp(k(appStartMatch[1]!), req, scope)
    }

    // POST /apps/:name/restart - restart app
    const appRestartMatch = path.match(/^\/apps\/([a-z0-9-]+)\/restart$/)
    if (appRestartMatch && req.method === "POST") {
      return this.handleRestartApp(k(appRestartMatch[1]!), req, scope)
    }

    // GET /apps/:name/logs - get app logs
    const appLogsMatch = path.match(/^\/apps\/([a-z0-9-]+)\/logs$/)
    if (appLogsMatch && req.method === "GET") {
      return this.handleGetAppLogs(k(appLogsMatch[1]!), url, scope)
    }

    // GET /apps/:name/status - live container state per service
    const appStatusMatch = path.match(/^\/apps\/([a-z0-9-]+)\/status$/)
    if (appStatusMatch && req.method === "GET") {
      return this.handleGetAppStatus(k(appStatusMatch[1]!), scope)
    }

    // /apps/:name/thumbnail - GET the card preview image, POST to regenerate it
    const appThumbMatch = path.match(/^\/apps\/([a-z0-9-]+)\/thumbnail$/)
    if (appThumbMatch) {
      const thumbName = k(appThumbMatch[1]!)
      if (req.method === "GET") return this.handleGetThumbnail(thumbName)
      if (req.method === "POST") return this.handleRefreshAppThumbnail(thumbName)
    }

    return this.error("Not found", 404)
  }

  // App handlers
  // An app as `scope` sees it: secrets scrubbed, a tenant's key as its bare name.
  private appView(app: App, scope: Scope): App {
    return { ...scrubApp(app), name: this.tenants.displayName(app.name, scope) }
  }

  // Why a tenant may not put `fields` in its app, or null. A compose stack can
  // mount the host and pick its networks; a volume path reaches the host's
  // files; a build context or Dockerfile outside the clone reads the agent's
  // data. The operator (god key or admin user) is not restricted.
  private tenantAppViolation(
    caller: Caller,
    fields: {
      compose?: boolean
      volumes?: { name: string }[]
      git?: { repoUrl?: string; context?: string; dockerfile?: string }
      env?: Record<string, string>
      secrets?: Record<string, string>
    }
  ): string | null {
    if (caller.admin) return null
    if (fields.compose) return "Compose apps are not available to a tenant"
    // Any other scheme or a bare path clones from the agent's own disk or
    // network (file://, ssh with the agent's keys)
    if (fields.git?.repoUrl !== undefined && (typeof fields.git.repoUrl !== "string" || !fields.git.repoUrl.startsWith("https://"))) {
      return "git.repoUrl must be an https:// URL"
    }
    for (const field of ["env", "secrets"] as const) {
      for (const key of Object.keys(fields[field] ?? {})) {
        const upper = key.toUpperCase()
        if (!ENV_KEY_RE.test(key) || TENANT_DENIED_ENV.includes(upper) || TENANT_DENIED_ENV_PREFIXES.some((p) => upper.startsWith(p))) {
          return `${field === "env" ? "Env" : "Secret"} key '${key}' is not allowed for a tenant app`
        }
      }
    }
    for (const field of ["context", "dockerfile"] as const) {
      const path = fields.git?.[field]
      if (path === undefined) continue
      if (typeof path !== "string" || isAbsolute(path) || path.split("/").includes("..")) {
        return `git.${field} must be a relative path inside the repository`
      }
    }
    const volumes: unknown = fields.volumes ?? []
    const isMount = (v: unknown) =>
      typeof v === "object" && v !== null && typeof (v as { name?: unknown }).name === "string" &&
      typeof (v as { mountPath?: unknown }).mountPath === "string"
    if (!Array.isArray(volumes) || !volumes.every(isMount)) {
      return "'volumes' must be a list of { name, mountPath }"
    }
    for (const volume of volumes as { name: string }[]) {
      if (!VOLUME_NAME_RE.test(volume.name)) {
        return `Volume '${volume.name}' must be a plain name (letters, digits, '.', '_', '-'), not a path`
      }
    }
    return null
  }

  // Why the site or app `key` can't take `domains` as its custom domains, or
  // null. One rule set for sites and apps: platform hostnames and other
  // scopes' apexes are reserved, and a hostname another site or app already
  // routes is taken (its holder is named only when the caller can see it).
  // The operator's apps are the one exception to the reservation: they may
  // take any `*.<primary>` hostname but the API's, as they always could.
  private customDomainsViolation(kind: "site" | "app", key: string, domains: string[], caller: Caller): string | null {
    const owner = this.tenants.ownerOf(key)
    const primary = this.tenants.primaryDomain
    for (const domain of domains) {
      if (kind === "app" && caller.admin && !owner && domain.endsWith(`.${primary}`) && domain !== `api.${primary}`) continue
      const conflict = this.tenants.customDomainConflict(domain, owner)
      if (conflict) return conflict
    }
    const holders = [
      ...this.storage.list().map((site) => ({
        kind: "site",
        key: site.name,
        hosts: [this.tenants.host(site.name), ...this.storage.customDomains(site, this.tenants)],
      })),
      ...this.appStorage.list().map((app) => ({
        kind: "app",
        key: app.name,
        hosts: this.appStorage.routedDomains(app, this.tenants),
      })),
    ]
    for (const holder of holders) {
      if (holder.kind === kind && holder.key === key) continue
      const overlap = domains.filter((d) => holder.hosts.includes(d))
      if (overlap.length === 0) continue
      const seen = this.tenants.sees(holder.key, caller) ? this.tenants.nameIn(holder.key, caller.scope) : null
      return `Domain(s) already in use${seen ? ` by ${holder.kind} '${seen}'` : ""}: ${overlap.join(", ")}`
    }
    return null
  }

  private async handleListApps(caller: Caller): Promise<Response> {
    const apps = this.appStorage.list().filter((app) => this.tenants.sees(app.name, caller))

    // Get TLS status from Traefik if available
    const tlsStatusMap = this.traefik ? await this.traefik.getAllRoutersTlsStatus() : new Map()

    const appInfos: AppInfo[] = apps.map((app) => scrubApp({
      ...this.appStorage.toInfo(app, this.tenants, caller.scope),
      tls: tlsStatusMap.get(`siteio-${app.name}`) || "pending",
      hasThumbnail: this.thumbnails?.has(app.name) ?? false,
    }))
    return this.json(appInfos)
  }

  private handleGetApp(name: string, scope: Scope): Response {
    const app = this.appStorage.get(name)
    if (!app) {
      return this.error("App not found", 404)
    }
    return this.json(this.appView(app, scope))
  }

  private async handleCreateApp(req: Request, caller: Caller): Promise<Response> {
    const scope = caller.scope
    try {
      const body = (await req.json()) as {
        name: string
        type?: string
        image?: string
        git?: {
          repoUrl: string
          branch?: string
          dockerfile?: string
          context?: string
          token?: string
          autoDeploy?: unknown
        }
        dockerfileContent?: string
        composeContent?: string
        composePath?: string
        envFileContent?: string
        primaryService?: string
        internalPort?: number
        domains?: string[]
        env?: Record<string, string>
        secrets?: Record<string, string>
        volumes?: Array<{ name: string; mountPath: string }>
        restartPolicy?: string
      }

      if (!body.name) {
        return this.error("App name is required")
      }

      // The key the app is stored, built, run and routed under. keyFor checks
      // a tenant's bare name; a primary name is checked here.
      const name = this.tenants.keyFor(body.name, scope)
      if (!scope) assertValidNewName(name, "App")
      if (this.appStorage.exists(name)) return this.error(`App '${body.name}' already exists`)

      const domains = body.domains === undefined ? [] : normalizeDomains(body.domains)
      const domainViolation = this.customDomainsViolation("app", name, domains, caller)
      if (domainViolation) return this.error(domainViolation)

      const hasCompose = !!body.composeContent || !!body.composePath
      const hasGit = !!body.git
      const hasImage = !!body.image
      const hasInlineDockerfile = !!body.dockerfileContent

      const violation = this.tenantAppViolation(caller, {
        compose: hasCompose,
        volumes: body.volumes,
        git: body.git,
        env: body.env,
        secrets: body.secrets,
      })
      if (violation) return this.error(violation)

      // Mutual exclusivity: image / inline-dockerfile / compose / git.
      // git may coexist with composePath OR GitSource.dockerfile, not both.
      const primarySources = [hasImage, hasInlineDockerfile, hasCompose, hasGit].filter(Boolean).length
      if (primarySources === 0) {
        return this.error("Either image, git source, dockerfile, or compose is required")
      }
      if (hasImage && (hasInlineDockerfile || hasCompose || hasGit)) {
        return this.error("--image cannot be combined with other source flags")
      }
      if (hasInlineDockerfile && (hasCompose || hasGit)) {
        return this.error("--file cannot be combined with git or compose sources")
      }
      if (body.composeContent && body.composePath) {
        return this.error("Specify either composeContent (inline) or composePath (git), not both")
      }
      if (body.composePath && !hasGit) {
        return this.error("composePath requires --git")
      }
      if (hasCompose && !body.primaryService) {
        return this.error("primaryService is required when using a compose file")
      }
      if (!hasCompose && body.primaryService) {
        return this.error("primaryService is only valid with a compose source")
      }
      if (body.envFileContent && !hasCompose) {
        return this.error("envFileContent is only valid when a compose file is provided")
      }

      if (body.git && !body.git.repoUrl) {
        return this.error("Git repository URL is required")
      }
      if (body.git?.autoDeploy !== undefined) {
        if (!isAutoDeployMode(body.git.autoDeploy)) {
          return this.error(`autoDeploy must be one of: ${AUTO_DEPLOY_MODES.join(", ")}`)
        }
        if (body.composeContent) {
          return this.error("autoDeploy is only supported on git apps: an uploaded compose file has no repository to watch")
        }
      }

      // Determine image tag for locally-built or compose-tagged apps.
      const image =
        hasGit || hasInlineDockerfile || hasCompose
          ? this.docker.imageTag(name)
          : body.image!

      // Persist inline Dockerfile / compose file up-front; roll back on create failure.
      if (body.dockerfileContent) {
        this.dockerfiles.write(name, body.dockerfileContent)
      }
      if (body.composeContent) {
        this.compose.writeBaseInline(name, body.composeContent)
      }
      if (body.envFileContent) {
        this.compose.writeBaseEnv(name, body.envFileContent)
      }

      try {
        const composeField: App["compose"] = hasCompose
          ? body.composeContent
            ? { source: "inline", primaryService: body.primaryService! }
            : { source: "git", path: body.composePath!, primaryService: body.primaryService! }
          : undefined
        // Uploaded files are checked now; a git repo is only cloned at deploy
        const warnings =
          composeField?.source === "inline"
            ? await this.checkUploadedCompose({ name, domains: domains, compose: composeField })
            : undefined

        const app = this.appStorage.create({
          name,
          type: "container",
          image,
          git: body.git
            ? {
                repoUrl: body.git.repoUrl,
                branch: body.git.branch || "main",
                dockerfile: body.git.dockerfile || "Dockerfile",
                context: body.git.context,
                token: body.git.token,
                ...(isAutoDeployMode(body.git.autoDeploy) && { autoDeploy: body.git.autoDeploy }),
              }
            : undefined,
          dockerfile: body.dockerfileContent ? { source: "inline" } : undefined,
          compose: composeField,
          internalPort: body.internalPort || 80,
          domains: domains,
          env: { ...body.env, ...body.secrets },
          ...(body.secrets && Object.keys(body.secrets).length > 0 && { secretKeys: Object.keys(body.secrets) }),
          volumes: body.volumes || [],
          restartPolicy: (body.restartPolicy as "always" | "unless-stopped" | "on-failure" | "no") || "unless-stopped",
          status: "pending",
        })

        return this.json({ ...this.appView(app, scope), ...(warnings && { warnings }) })
      } catch (err) {
        if (body.dockerfileContent) this.dockerfiles.remove(name)
        if (body.composeContent) this.compose.remove(name)
        throw err
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to create app"
      return this.error(message, 400)
    }
  }

  private async handleUpdateApp(name: string, req: Request, caller: Caller): Promise<Response> {
    const scope = caller.scope
    try {
      const app = this.appStorage.get(name)
      if (!app) {
        return this.error("App not found", 404)
      }

      // `compose` is server-owned: clients change it through primaryService only
      const {
        composeContent,
        envFileContent,
        primaryService,
        compose: _ignored,
        autoDeployRef: _ref,
        autoDeployCheckedAt: _checkedAt,
        autoDeployError: _error,
        ...body
      } = (await req.json()) as Partial<Omit<App, "name" | "createdAt">> & {
        secrets?: Record<string, string>
        composeContent?: string
        envFileContent?: string
        primaryService?: string
      }

      if (body.domains !== undefined) {
        body.domains = normalizeDomains(body.domains)
        const domainViolation = this.customDomainsViolation("app", name, body.domains, caller)
        if (domainViolation) return this.error(domainViolation)
      }

      const violation = this.tenantAppViolation(caller, { volumes: body.volumes, git: body.git, env: body.env, secrets: body.secrets })
      if (violation) return this.error(violation)

      // Compose sources: same fields as create, replaced in place so a stack
      // can change without removing the app (and its volumes).
      const filesChange = composeContent !== undefined || envFileContent !== undefined
      if (filesChange || primaryService !== undefined) {
        if (!app.compose) {
          return this.error("composeContent, envFileContent and primaryService are only valid on compose apps")
        }
        if (composeContent !== undefined && app.compose.source !== "inline") {
          return this.error("This app's compose file comes from its git repository: push the change there and redeploy")
        }
        if (composeContent !== undefined && !composeContent.trim()) {
          return this.error("composeContent cannot be empty")
        }
        if (primaryService !== undefined && !primaryService.trim()) {
          return this.error("primaryService cannot be empty")
        }
      }

      // Auto-deploy only runs git apps: single-container, or a compose stack
      // from the repository. A new mode, repository or branch starts from a
      // clean poller state.
      const incomingGit = body.git as { autoDeploy?: unknown; repoUrl?: unknown; branch?: unknown } | undefined
      const autoDeploy = incomingGit?.autoDeploy
      if (autoDeploy !== undefined) {
        if (!isAutoDeployMode(autoDeploy)) {
          return this.error(`autoDeploy must be one of: ${AUTO_DEPLOY_MODES.join(", ")}`)
        }
        if (!supportsAutoDeploy(app)) {
          return this.error("autoDeploy is only supported on git apps: single-container, or a compose stack from the repository")
        }
      }
      const changed = (incoming: unknown, current: unknown) => incoming !== undefined && incoming !== current
      const autoDeployReset =
        changed(autoDeploy, app.git?.autoDeploy ?? "off") ||
        changed(incomingGit?.repoUrl, app.git?.repoUrl) ||
        changed(incomingGit?.branch, app.git?.branch)
          ? { autoDeployRef: undefined, autoDeployError: undefined }
          : {}

      // Field-level merge for git so partial updates (e.g. only --git-token or
      // only --dockerfile) preserve other stored fields. Also strip clients'
      // incoming `tokenSet` — it's an output-only hint.
      if (body.git && app.git) {
        const { tokenSet: _drop, ...incoming } = body.git as typeof body.git & { tokenSet?: boolean }
        body.git = { ...app.git, ...incoming }
      }

      // Write the new files, then check them and update the record; put the
      // previous files back if either step rejects the request.
      const compose = app.compose && primaryService !== undefined ? { ...app.compose, primaryService } : app.compose
      const previous = filesChange ? this.compose.snapshot(name) : undefined
      if (composeContent !== undefined) this.compose.writeBaseInline(name, composeContent)
      if (envFileContent !== undefined) this.compose.writeBaseEnv(name, envFileContent)

      let updated: App | null
      let warnings: string[] | undefined
      try {
        if (compose?.source === "inline" && (filesChange || primaryService !== undefined)) {
          // Checked against the domains this same request may set
          warnings = await this.checkUploadedCompose({ name, domains: body.domains ?? app.domains, compose })
        }
        updated = this.appStorage.update(name, {
          ...body,
          ...autoDeployReset,
          ...(compose !== app.compose && { compose }),
        })
      } catch (err) {
        if (previous) this.compose.restore(name, previous)
        throw err
      }
      if (!updated) {
        return this.error("Failed to update app", 500)
      }

      return this.json({ ...this.appView(updated, scope), ...(warnings && { warnings }) })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to update app"
      return this.error(message, 400)
    }
  }

  private async handleDeleteApp(name: string): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) {
      return this.error("App not found", 404)
    }
    if (this.isDeploying(name)) {
      return this.error("Deploy already in progress", 409)
    }

    if (app.compose) {
      const project = `siteio-${name}`
      // The images the stack built, read before down while its files are there.
      let images: string[] = []
      try {
        const files = this.composeFiles(app)
        const envFile = this.writeComposeEnvFile(app)
        try {
          images = builtImages(await this.docker.composeConfig(project, files, envFile), project)
        } catch {
          // Without its config, its images stay: never guess which to remove.
        }
        await this.docker.composeDown(project, files, envFile)
      } catch {
        // Best-effort; the base file may be missing if the repo was cleaned up.
      }
      for (const image of images) {
        try {
          await this.docker.removeUnusedImage(image)
        } catch {
          // Best-effort, like the rest: an image left behind does not keep the app.
        }
      }
      try {
        this.compose.remove(name)
      } catch {
        // Ignore
      }
    } else {
      if (this.docker.containerExists(name)) {
        try {
          await this.docker.remove(name)
        } catch {
          // Ignore
        }
      }
      if (app.dockerfile && this.dockerfiles.exists(name)) {
        try {
          this.dockerfiles.remove(name)
        } catch {
          // Ignore
        }
      }
      if (app.git || app.dockerfile) {
        try {
          const imageTag = this.docker.imageTag(name)
          await this.docker.removeImage(imageTag)
        } catch {
          // Ignore
        }
      }
    }

    if (app.git && this.git.exists(name)) {
      try {
        await this.git.remove(name)
      } catch {
        // Ignore
      }
    }

    const deleted = this.appStorage.delete(name)
    if (!deleted) {
      return this.error("Failed to delete app", 500)
    }
    this.thumbnails?.delete(name)
    return this.json(null)
  }

  private async handleDeployApp(name: string, url: URL, req: Request, scope: Scope): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) {
      return this.error("App not found", 404)
    }
    if (app.status === "stopped") return this.stoppedError("app", name, scope)

    const noCache = url.searchParams.get("noCache") === "true"

    // Optional JSON body lets the client push a fresh Dockerfile at deploy time
    // (for inline-dockerfile apps only). The body is optional — bare POSTs still work.
    let newDockerfileContent: string | undefined
    const contentType = req.headers.get("Content-Type") || ""
    if (contentType.includes("application/json")) {
      try {
        const body = (await req.json()) as { dockerfileContent?: string }
        newDockerfileContent = body.dockerfileContent
      } catch {
        // Empty or malformed body — ignore, treat as bare deploy
      }
    }

    if (newDockerfileContent && !app.dockerfile) {
      return this.error("Cannot override Dockerfile: app was not created with -f", 400)
    }

    const deployedBy = this.requestUser(req)
    try {
      if (app.compose) {
        const { updated, warnings } = await this.deployComposeApp(app, { deployedBy })
        return this.json({ ...this.appView(updated, scope), url: this.appStorage.url(updated, this.tenants), warnings })
      }
      const updated = await this.deployContainerApp(name, { noCache, dockerfileContent: newDockerfileContent, deployedBy })
      return this.json({ ...this.appView(updated, scope), url: this.appStorage.url(updated, this.tenants) })
    } catch (err) {
      const status = err instanceof DeployError ? err.status : 500
      return this.error(err instanceof Error ? err.message : "Failed to deploy app", status)
    }
  }

  /**
   * Write the siteio override for the app's current config and bring the
   * project up. Returns the primary service's container ID. Throws DeployError.
   */
  private async composeUpApp(app: App): Promise<{ containerId?: string; warnings: string[] }> {
    const { name, compose } = app
    if (!compose) throw new DeployError("Not a compose app", 400)
    const project = `siteio-${name}`

    // Resolve the base file alone: it must hold the primary service, and
    // the override needs the networks that service is already on.
    let resolved: { spec: ComposeSpec; warnings: string[] }
    try {
      resolved = await this.resolveComposeBase(app)
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err
      throw new DeployError(err.message, 400)
    }
    const primary = resolved.spec.services[compose.primaryService] as { networks?: Record<string, unknown> }

    // Regenerate the override every time so env/domain updates apply
    const overrideYaml = buildOverride(app, {
      domains: this.appStorage.routedDomains(app, this.tenants),
      baseNetworks: Object.keys(primary.networks ?? {}),
      dataDir: this.config.dataDir,
    })
    this.compose.writeOverride(name, overrideYaml)
    const files = [this.composeBasePath(app), this.compose.overridePath(name)]
    const envFile = this.writeComposeEnvFile(app)

    await this.docker.composeUp(project, files, envFile)
    const ps = await this.docker.composePs(project, files, envFile)
    const containerId = ps.find((s) => s.service === compose.primaryService)?.containerId
    return { containerId, warnings: resolved.warnings }
  }

  // Traefik reads the labels baked into an image too: a tenant's image could
  // route any hostname, the operator's API included, to itself. Tenant
  // containers run from the inspected ID, so a concurrent retag can't swap it.
  private async tenantSafeImage(name: string, image: string): Promise<string> {
    if (!this.tenants.ownerOf(name)) return image
    const { id, labels } = await this.docker.imageInspect(image)
    if (Object.keys(labels).some((key) => key.toLowerCase().startsWith("traefik."))) {
      throw new DeployError("Image labels starting with 'traefik.' are not allowed for tenant apps", 400)
    }
    return id
  }

  // Replace the app's container with one running `image`, routed on its
  // domains. Returns the new container ID.
  private async runAppContainer(app: App, image: string): Promise<string> {
    if (this.docker.containerExists(app.name)) await this.docker.remove(app.name)
    const labels = this.docker.buildTraefikLabels(app.name, this.appStorage.routedDomains(app, this.tenants), app.internalPort)
    return this.docker.run({
      name: app.name,
      image,
      internalPort: app.internalPort,
      env: app.env,
      volumes: app.volumes,
      restartPolicy: app.restartPolicy,
      network: "siteio-network",
      labels,
    })
  }

  /**
   * Deploy a compose app: (re)write the siteio override and bring the project
   * up. `ref` overrides the git branch of a git stack (a tag, for
   * auto-deploy). Throws DeployError.
   */
  async deployComposeApp(
    app: App,
    opts: { ref?: string; deployedBy?: string } = {}
  ): Promise<{ updated: App; warnings: string[] }> {
    const { name, compose } = app
    const { deployedBy } = opts
    if (!compose) throw new DeployError("Not a compose app", 400)
    if (this.deploying.has(name)) throw new DeployError("Deploy already in progress", 409)
    this.deploying.add(name)
    try {
      return await this.deployComposeAppLocked(app, compose, opts.ref, deployedBy)
    } finally {
      this.deploying.delete(name)
    }
  }

  private async deployComposeAppLocked(
    app: App,
    compose: NonNullable<App["compose"]>,
    ref: string | undefined,
    deployedBy: string | undefined
  ): Promise<{ updated: App; warnings: string[] }> {
    const { name } = app
    if (!this.docker.isAvailable()) throw new DeployError("Docker is not available", 500)
    try {
      // Ensure Traefik can reach the service
      this.docker.ensureNetwork()

      // Resolve base compose file (git stacks are cloned first)
      if (compose.source === "git") {
        if (!app.git) throw new DeployError("Git source missing on compose app", 500)
        await this.git.clone(name, app.git.repoUrl, ref ?? app.git.branch, app.git.token)
      }
      const basePath = this.composeBasePath(app)
      if (!existsSync(basePath)) {
        throw new DeployError(
          compose.source === "git" ? `Compose file not found at '${compose.path}'` : "Compose file not found for app",
          400
        )
      }

      const { containerId, warnings } = await this.composeUpApp(app)

      const commitHash = compose.source === "git" ? await this.git.getCommitHash(name) : undefined

      const updated = this.appStorage.update(name, {
        status: "running",
        containerId,
        deployedAt: new Date().toISOString(),
        lastBuildAt: new Date().toISOString(),
        autoDeployError: undefined,
        ...(commitHash && { commitHash }),
      })
      if (!updated) throw new DeployError("App not found", 404)
      this.pageApp(updated, "deployed", deployedBy)
      return { updated, warnings }
    } catch (err) {
      this.appStorage.update(name, { status: "failed" })
      const message = err instanceof Error ? err.message : "Failed to deploy app"
      this.pageAppFailure(app, message, deployedBy)
      if (err instanceof DeployError) throw err
      throw new DeployError(message, 500)
    }
  }


  /**
   * Deploy a single-container app: build or pull the new image while the old
   * container keeps running, then swap. `ref` overrides the git branch (a tag,
   * for auto-deploy). Throws DeployError.
   */
  async deployContainerApp(
    name: string,
    opts: { ref?: string; noCache?: boolean; dockerfileContent?: string; deployedBy?: string } = {}
  ): Promise<App> {
    const app = this.appStorage.get(name)
    if (!app) throw new DeployError("App not found", 404)
    if (app.compose) throw new DeployError("Compose apps are not single-container apps", 400)
    if (this.deploying.has(name)) throw new DeployError("Deploy already in progress", 409)

    this.deploying.add(name)
    let swapped = false
    try {
      if (!this.docker.isAvailable()) throw new DeployError("Docker is not available", 500)
      this.docker.ensureNetwork()

      let imageToRun: string
      let commitHash: string | undefined
      let lastBuildAt: string | undefined

      if (app.git) {
        await this.git.clone(name, app.git.repoUrl, opts.ref ?? app.git.branch, app.git.token)
        const repoPath = this.git.repoPath(name)

        // Context and Dockerfile paths are relative to the repo root, like
        // docker -f, and never leave it: the build would read the agent's data.
        const contextPath = app.git.context ? join(repoPath, app.git.context) : repoPath
        const dockerfilePath = join(repoPath, app.git.dockerfile)
        const inRepo = (path: string) => resolve(path) === resolve(repoPath) || resolve(path).startsWith(resolve(repoPath) + sep)
        if (!inRepo(contextPath) || !inRepo(dockerfilePath)) {
          throw new DeployError("Build context and Dockerfile can't be outside the repository", 400)
        }
        if (app.git.context && !existsSync(contextPath)) {
          throw new DeployError(`Context directory not found at '${app.git.context}'`, 400)
        }
        if (!existsSync(dockerfilePath)) {
          throw new DeployError(`Dockerfile not found at '${app.git.dockerfile}'`, 400)
        }
        // The repo is the app's: a committed symlink can still point out of
        // it, and Docker follows it.
        const realRepo = realpathSync(repoPath)
        const realInRepo = (path: string) => realpathSync(path) === realRepo || realpathSync(path).startsWith(realRepo + sep)
        if (!realInRepo(contextPath) || !realInRepo(dockerfilePath)) {
          throw new DeployError("Build context and Dockerfile can't be outside the repository", 400)
        }

        imageToRun = this.docker.imageTag(name)
        await this.docker.build({ contextPath, dockerfilePath, tag: imageToRun, noCache: opts.noCache })
        commitHash = await this.git.getCommitHash(name)
        lastBuildAt = new Date().toISOString()
      } else if (app.dockerfile) {
        // Inline-dockerfile app: build from the stored Dockerfile in an empty context.
        // The Dockerfile must be self-contained (no COPY/ADD from context).
        if (opts.dockerfileContent) this.dockerfiles.write(name, opts.dockerfileContent)
        if (!this.dockerfiles.exists(name)) {
          throw new DeployError("Dockerfile not found for app — re-run deploy with -f", 400)
        }
        imageToRun = this.docker.imageTag(name)
        await this.docker.build({
          contextPath: this.dockerfiles.contextPath(name),
          dockerfilePath: this.dockerfiles.dockerfilePath(name),
          tag: imageToRun,
          noCache: opts.noCache,
        })
        lastBuildAt = new Date().toISOString()
      } else {
        // Image-based app: pull from registry
        await this.docker.pull(app.image)
        imageToRun = app.image
      }

      imageToRun = await this.tenantSafeImage(name, imageToRun)

      // The new image is ready: only now replace the running container, if
      // the app still exists.
      if (!this.appStorage.get(name)) throw new DeployError("App not found", 404)
      swapped = true
      const containerId = await this.runAppContainer(app, imageToRun)

      const updated = this.appStorage.update(name, {
        status: "running",
        containerId,
        deployedAt: new Date().toISOString(),
        autoDeployError: undefined,
        ...(commitHash && { commitHash }),
        ...(lastBuildAt && { lastBuildAt }),
      })
      if (!updated) throw new DeployError("App not found", 404)
      this.pageApp(updated, "deployed", opts.deployedBy)

      // Refresh the card preview in the background — deploy stays fast.
      this.captureAppThumbnail(updated)
      return updated
    } catch (err) {
      // Before the swap an existing container is untouched, so its status
      // stands; with none, nothing is running.
      if (swapped || !this.docker.containerExists(name)) this.appStorage.update(name, { status: "failed" })
      const message = err instanceof Error ? err.message : "Failed to deploy app"
      this.pageAppFailure(app, message, opts.deployedBy)
      if (err instanceof DeployError) throw err
      throw new DeployError(message, 500)
    } finally {
      this.deploying.delete(name)
    }
  }

  // Take an app offline: stop its containers and turn their restart policy
  // off, so Traefik has no route and a reboot can't revive them. The
  // containers stay, so their anonymous volumes come back on `start`.
  private async handleStopApp(name: string, req: Request, scope: Scope): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) {
      return this.error("App not found", 404)
    }
    if (app.status === "stopped") return this.error(`App '${this.tenants.displayName(name, scope)}' is already stopped`, 409)
    if (this.isDeploying(name)) {
      return this.error("Deploy already in progress", 409)
    }
    try {
      // Containers stay (their anonymous volumes with them); with the restart
      // policy off, a daemon or server restart can't bring them back.
      if (app.compose) {
        const files = this.composeFiles(app)
        const envFile = this.writeComposeEnvFile(app)
        await this.docker.composeStop(`siteio-${name}`, files, envFile)
        for (const s of await this.docker.composePs(`siteio-${name}`, files, envFile)) {
          await this.docker.setRestartPolicy(s.containerId, "no")
        }
      } else if (this.docker.containerExists(name)) {
        await this.docker.stop(name)
        await this.docker.setRestartPolicy(this.docker.containerName(name), "no")
      }
      const updated = this.appStorage.update(name, { status: "stopped" })!
      this.pageApp(updated, "stopped", this.requestUser(req))
      return this.json(this.appView(updated, scope))
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to stop app"
      return this.error(message, 500)
    }
  }

  // Bring a stopped app back. Single container: the same container, with its
  // restart policy put back; settings changed while stopped apply on the next
  // deploy. Gone container: recreate it from the image on the server, or
  // deploy when that is gone too. Compose: `compose up` (unchanged containers
  // are reused), then each service's restart policy put back.
  private async startApp(app: App, by?: string): Promise<App> {
    if (!this.docker.isAvailable()) throw new DeployError("Docker is not available", 500)
    this.docker.ensureNetwork()
    const name = app.name
    const image = app.git || app.dockerfile ? this.docker.imageTag(name) : app.image
    const hasContainer = !app.compose && this.docker.containerExists(name)
    if (!app.compose && !hasContainer && !this.docker.imageExists(image)) return this.deployContainerApp(name, { deployedBy: by })
    try {
      let containerId = app.containerId
      if (app.compose) {
        containerId = (await this.composeUpApp(app)).containerId
        const { spec } = await this.resolveComposeBase(app)
        const project = `siteio-${name}`
        const files = this.composeFiles(app)
        for (const s of await this.docker.composePs(project, files, this.writeComposeEnvFile(app))) {
          const svc = spec.services[s.service] as { restart?: string; deploy?: { restart_policy?: { condition?: string } } } | undefined
          // Compose v2 maps deploy.restart_policy.condition to the container policy when `restart` is unset
          const restart =
            svc?.restart ?? ({ any: "always", "on-failure": "on-failure" } as Record<string, string>)[svc?.deploy?.restart_policy?.condition ?? ""] ?? "no"
          await this.docker.setRestartPolicy(s.containerId, restart)
        }
      } else if (hasContainer) {
        await this.docker.setRestartPolicy(this.docker.containerName(name), app.restartPolicy)
        await this.docker.start(name)
      } else {
        containerId = await this.runAppContainer(app, await this.tenantSafeImage(name, image))
      }
      const updated = this.appStorage.update(name, { status: "running", containerId })
      if (!updated) throw new DeployError("App not found", 404)
      this.pageApp(updated, "started", by)
      return updated
    } catch (err) {
      this.appStorage.update(name, { status: "failed" })
      if (err instanceof DeployError) throw err
      throw new DeployError(err instanceof Error ? err.message : "Failed to start app", 500)
    }
  }

  private async handleStartApp(name: string, req: Request, scope: Scope): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) return this.error("App not found", 404)
    if (app.status !== "stopped") return this.error(`App '${this.tenants.displayName(name, scope)}' is not stopped`, 409)
    if (this.isDeploying(name)) return this.error("Deploy already in progress", 409)
    try {
      const updated = await this.startApp(app, this.requestUser(req))
      return this.json(this.appView(updated, scope))
    } catch (err) {
      const status = err instanceof DeployError ? err.status : 500
      return this.error(err instanceof Error ? err.message : "Failed to start app", status)
    }
  }

  private async handleRestartApp(name: string, req: Request, scope: Scope): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) {
      return this.error("App not found", 404)
    }
    if (this.isDeploying(name)) {
      return this.error("Deploy already in progress", 409)
    }
    if (app.status === "stopped") return this.handleStartApp(name, req, scope)
    try {
      if (app.compose) {
        const files = this.composeFiles(app)
        await this.docker.composeRestart(`siteio-${name}`, files, this.writeComposeEnvFile(app))
        const updated = this.appStorage.update(name, { status: "running" })
        this.pageApp(app, "restarted", this.requestUser(req))
        return this.json(updated && this.appView(updated, scope))
      }
      if (this.docker.containerExists(name)) {
        await this.docker.restart(name)
        const updated = this.appStorage.update(name, { status: "running" })
        this.pageApp(app, "restarted", this.requestUser(req))
        return this.json(updated && this.appView(updated, scope))
      }
      return this.error("Container does not exist. Deploy the app first.", 400)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to restart app"
      return this.error(message, 500)
    }
  }

  private async handleGetAppStatus(name: string, scope: Scope): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) {
      return this.error("App not found", 404)
    }

    try {
      let services: AppServiceStatus[]
      if (app.compose) {
        const primary = app.compose.primaryService
        const files = this.composeFiles(app)
        const ps = await this.docker.composePs(`siteio-${name}`, files, this.writeComposeEnvFile(app))
        services = ps.map(({ containerId: _id, ...s }) => ({ ...s, primary: s.service === primary }))
        if (!services.some((s) => s.primary)) {
          services.unshift({ service: primary, primary: true, state: "missing" })
        }
      } else {
        const inspect = await this.docker.inspect(name)
        const service = this.tenants.displayName(name, scope)
        services = [
          inspect
            ? { service, primary: true, state: inspect.state.status, exitCode: inspect.state.exitCode }
            : { service, primary: true, state: "missing" },
        ]
      }

      const response: AppStatus = { name: this.tenants.displayName(name, scope), services }
      return this.json(response)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to get app status"
      return this.error(message, 500)
    }
  }

  private async handleGetAppLogs(name: string, url: URL, scope: Scope): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) {
      return this.error("App not found", 404)
    }

    const tail = parseInt(url.searchParams.get("tail") || "100", 10)
    const service = url.searchParams.get("service") || undefined
    const all = url.searchParams.get("all") === "true"

    if ((service || all) && !app.compose) {
      return this.error("`service` and `all` are only valid on compose-based apps", 400)
    }

    try {
      let logs: string
      if (app.compose) {
        const files = this.composeFiles(app)
        logs = await this.docker.composeLogs(`siteio-${name}`, files, this.writeComposeEnvFile(app), {
          tail,
          all,
          service: all ? undefined : (service ?? app.compose.primaryService),
        })
      } else {
        logs = await this.docker.logs(name, tail)
      }

      const response: ContainerLogs = { name: this.tenants.displayName(name, scope), logs, lines: tail }
      return this.json(response)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to get logs"
      return this.error(message, 500)
    }
  }

  // Add a tenant and serve it at once, like `siteio agent tenant add` but
  // without the restart. DNS (*.<domain> → this server) is the caller's job.
  private async handleAddTenant(req: Request): Promise<Response> {
    let body: { domain?: unknown; apps?: unknown; platformPaths?: unknown }
    try {
      body = (await req.json()) as { domain?: unknown; apps?: unknown; platformPaths?: unknown }
    } catch {
      return this.error("Invalid JSON body")
    }
    if (typeof body?.domain !== "string") return this.error("'domain' is required")
    if (body.apps !== undefined && typeof body.apps !== "boolean") return this.error("'apps' must be true or false")
    if (body.platformPaths !== undefined && typeof body.platformPaths !== "boolean") {
      return this.error("'platformPaths' must be true or false")
    }
    const domain = body.domain.trim().toLowerCase()

    const reason = this.tenants.checkNewTenant(domain, tenantServices(this.storage, this.appStorage))
    if (reason) return this.error(reason)

    const tenant = newTenant(domain, { apps: body.apps, platformPaths: body.platformPaths })
    // Append to what's on disk, which may hold tenants added on-box since start.
    const persisted = (loadAgentConfig(this.config.dataDir).tenants ?? []).filter((t) => t.domain !== domain)
    updateAgentConfig(this.config.dataDir, { tenants: [...persisted, tenant] })
    this.tenants.add(tenant)
    this.routeTenants()

    const apiUrl = `https://api.${domain}`
    return this.json({
      domain,
      apiUrl,
      apiKey: tenant.apiKey,
      token: encodeToken(apiUrl, tenant.apiKey),
      apps: tenant.apps === true,
      platformPaths: tenant.platformPaths !== false,
    })
  }

  private handleListTenants(): Response {
    return this.json(this.tenants.summaries(tenantServices(this.storage, this.appStorage)))
  }

  // Remove an empty tenant and stop serving it at once, like
  // `siteio agent tenant remove` but without the restart.
  private handleRemoveTenant(rawDomain: string): Response {
    const domain = rawDomain.trim().toLowerCase()
    if (!this.tenants.tenants.some((t) => t.domain === domain)) return this.error(`No tenant '${domain}'`, 404)
    const blocker = this.tenants.removalBlocker(domain, tenantServices(this.storage, this.appStorage))
    if (blocker) return this.error(blocker)

    // Filter what's on disk, which may hold tenants added on-box since start.
    const persisted = (loadAgentConfig(this.config.dataDir).tenants ?? []).filter((t) => t.domain !== domain)
    updateAgentConfig(this.config.dataDir, { tenants: persisted })
    const removedUsers = this.users.deleteTenantUsers(domain)
    this.tenants.remove(domain)
    this.routeTenants()
    return this.json({ removed: domain, removedUsers })
  }

  // Bring Traefik's routing in line with a changed tenant list, without a restart.
  private routeTenants(): void {
    this.traefik?.setTenantRouting(this.tenants.apiHosts(), this.tenants.platformOffDomains())
  }

  // Site handlers

  // Sanitized, read-only view of the agent's runtime settings for the admin UI.
  // Secrets (apiKey, ACME/DNS env, Cloudflare token) are deliberately omitted.
  private handleGetAgentInfo(caller: Caller): Response {
    // A tenant or a main-domain member sees an agent of its own: its sites, and
    // its apps when it may run them. Host settings stay with the operator.
    if (!caller.admin) {
      const scope = caller.scope
      const apps = this.config.appsEnabled !== false && (scope ? scope.apps === true : true)
      return this.json({
        domain: this.tenants.baseDomain(scope),
        version: getVersion(),
        appsEnabled: apps,
        siteCount: this.storage.list().filter((s) => this.tenants.sees(s.name, caller)).length,
        appCount: apps ? this.appStorage.list().filter((a) => this.tenants.sees(a.name, caller)).length : 0,
        chat: scope ? { configured: false } : this.chatStatus(),
      })
    }
    const c = this.config
    return this.json({
      domain: c.domain,
      dataDir: c.dataDir,
      email: c.email ?? null,
      httpPort: c.httpPort,
      httpsPort: c.httpsPort,
      maxUploadSize: c.maxUploadSize,
      appsEnabled: c.appsEnabled !== false,
      version: getVersion(),
      siteCount: this.storage.list().length,
      appCount: this.appStorage.list().length,
      chat: this.chatStatus(),
      tenants: this.tenants.tenants.map((t) => t.domain).sort(),
    })
  }

  private async handleListSites(caller: Caller): Promise<Response> {
    const sites = this.storage.list().filter((s) => this.tenants.sees(s.name, caller))
    // Site containers register Traefik routers named `siteio-<name>` via
    // docker labels — same convention as apps.
    const tlsStatusMap = this.traefik ? await this.traefik.getAllRoutersTlsStatus() : new Map()
    return this.json(sites.map((p) => ({
      ...this.storage.toInfo(p, this.tenants, caller.scope),
      tls: tlsStatusMap.get(`siteio-${p.name}`) || "pending",
      hasThumbnail: this.thumbnails?.has(p.name) ?? false,
    })))
  }

  // `owner` adds the site's env (secret values stripped); share codes get none.
  private async handleGetSite(name: string, scope: Scope, owner = false): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    return this.json({
      ...(owner ? this.siteDetail(site, scope) : this.storage.toInfo(site, this.tenants, scope)),
      hasThumbnail: this.thumbnails?.has(name) ?? false,
      chatEnabled: !!this.chatController && !scope,
    })
  }

  private async handleDeleteSite(name: string): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    try {
      if (this.docker.isAvailable() && this.docker.containerExists(name)) {
        await this.docker.remove(name)
      }
    } catch {
      // best effort — proceed to remove metadata/code even if the container is gone
    }
    // A re-created site of the same key must not inherit old share/edit codes.
    for (const g of [...this.grants.listForSite(name), ...this.grants.listEditForSite(name)]) this.revokeGrant(g.id)
    this.storage.delete(name)
    this.thumbnails?.delete(name)
    this.chats.clear(name)
    return this.json({ deleted: true })
  }

  // Return the stored card preview (WebP). 404 when none exists — the UI falls
  // back to its placeholder. Keyed by name (site and app names can't collide —
  // both map to the same container name), so it serves either kind.
  private handleGetThumbnail(name: string): Response {
    const bytes = this.thumbnails?.read(name)
    if (!bytes) return this.error("No thumbnail", 404)
    const etag = `"${createHash("sha1").update(bytes).digest("base64url")}"`
    return new Response(bytes, {
      headers: { "Content-Type": "image/webp", "Cache-Control": "no-cache", ETag: etag },
    })
  }

  // Regenerate a site's preview on demand. Awaited (unlike the deploy-time
  // capture) so the UI knows when the fresh image is ready.
  private async handleRefreshSiteThumbnail(name: string): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (!this.thumbnails) return this.error("Thumbnails are not available", 503)
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)
    const result = await this.thumbnails.capture(name, this.siteInternalUrl(name))
    if (!result.ok) return this.error(result.reason || "Failed to capture thumbnail", 502)
    return this.json({ generated: true })
  }

  // Regenerate an app's preview on demand.
  private async handleRefreshAppThumbnail(name: string): Promise<Response> {
    const app = this.appStorage.get(name)
    if (!app) return this.error("App not found", 404)
    if (app.compose) return this.error("Previews aren't available for compose apps", 422)
    if (!this.thumbnails) return this.error("Thumbnails are not available", 503)
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)
    const result = await this.thumbnails.capture(name, this.appInternalUrl(app))
    if (!result.ok) return this.error(result.reason || "Failed to capture thumbnail", 502)
    return this.json({ generated: true })
  }

  // A site is reachable on siteio-network at its container name + PocketBase's
  // internal port. This is what the browserless container screenshots.
  private siteInternalUrl(name: string): string {
    return `http://${this.docker.containerName(name)}:8090`
  }

  // A single-container app is reachable on siteio-network at its container name
  // + its internal port. (Compose apps have non-deterministic container names on
  // the shared network, so previews are skipped for them — see captureAppThumbnail.)
  private appInternalUrl(app: App): string {
    return `http://${this.docker.containerName(app.name)}:${app.internalPort}`
  }

  // Fire-and-forget preview capture after a deploy. Never blocks or fails the
  // deploy; a short delay lets the container start serving before the shot.
  private captureThumbnail(name: string, url: string): void {
    if (!this.thumbnails) return
    const thumbnails = this.thumbnails
    void (async () => {
      await new Promise((r) => setTimeout(r, 2000))
      await thumbnails.capture(name, url)
    })()
  }

  // Preview an app after deploy. Only single-container apps are captured; a
  // compose app's primary service isn't reliably addressable by name here.
  private captureAppThumbnail(app: App): void {
    if (app.compose) return
    this.captureThumbnail(app.name, this.appInternalUrl(app))
  }

  private async handleGetSiteAdmin(name: string): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    const primary = this.tenants.host(name)
    return this.json({
      email: site.superuserEmail,
      password: site.superuserPassword,
      adminUrl: `https://${primary}/_/`,
    })
  }

  // `version` (optional) selects a past version, e.g. the base of a 3-way merge.
  private async handleDownloadSite(name: string, version: string | null = null, scope: Scope = null): Promise<Response> {
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    if (version !== null && !/^[1-9]\d*$/.test(version)) {
      return this.error("version must be a positive whole number", 400)
    }
    try {
      const zipData = version === null
        ? await this.storage.zipCode(name)
        : await this.storage.zipVersion(name, parseInt(version, 10))
      if (!zipData) {
        return version === null
          ? this.error("Failed to create zip", 500)
          : this.error(`Version ${version} not found in history`, 404)
      }
      return new Response(zipData, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${this.tenants.displayName(name, scope)}.zip"`,
          "Content-Length": String(zipData.length),
        },
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to download site"
      return this.error(message, 500)
    }
  }

  private async handleGetSiteLogs(name: string, url: URL, scope: Scope): Promise<Response> {
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    const tail = parseInt(url.searchParams.get("tail") || "100", 10)
    try {
      const logs = await this.docker.logs(name, tail)
      return this.json({ name: this.tenants.displayName(name, scope), logs, lines: tail } as ContainerLogs)
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to get logs"
      return this.error(message, 500)
    }
  }

  // Whether the AI chat editor is usable, plus which model/provider is active.
  // `site` optionally reports if a turn is currently running for that site.
  private chatStatus(site?: string): ChatConfigStatus & { active?: boolean } {
    const c = this.config.chat
    if (!c || !this.chatController) return { configured: false }
    return {
      configured: true,
      provider: c.provider,
      model: c.model,
      sandbox: c.sandbox,
      active: site ? this.chatController.isActive(site) : undefined,
    }
  }

  // GET /sites/:name/chat — transcript + config/active status (one call the UI
  // uses to render the tab and to resync after a dropped stream).
  private handleGetSiteChat(name: string): Response {
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    return this.json({ messages: this.chats.list(name), status: this.chatStatus(name) })
  }

  private handleClearSiteChat(name: string): Response {
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    if (this.chatController?.isActive(name)) {
      return this.error("Cannot clear history while a turn is running", 409)
    }
    this.chats.clear(name)
    return this.json({ cleared: true })
  }

  private handleStopSiteChat(name: string): Response {
    if (!this.chatController) return this.error("Chat is not configured", 400)
    const stopped = this.chatController.stop(name)
    return this.json({ stopped })
  }

  // POST /sites/:name/chat — run one turn, streaming agent activity as SSE.
  // The turn runs to completion server-side even if the client disconnects; the
  // persisted transcript (GET above) is the source of truth. Heartbeat comment
  // frames keep the connection under Bun's idle timeout between model steps.
  private handleSiteChat(name: string, req: Request, deployedBy?: string): Response {
    if (!this.chatController) return this.error("Chat is not configured", 400)
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    if (this.storage.get(name)?.status === "stopped") return this.stoppedError("site", name, this.tenants.ownerOf(name))

    const controller = this.chatController

    const stream = new ReadableStream<Uint8Array>({
      async start(sink) {
        const enc = new TextEncoder()
        let clientGone = false
        const send = (obj: unknown): void => {
          if (clientGone) return
          try {
            sink.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`))
          } catch {
            clientGone = true
          }
        }
        const heartbeat = setInterval(() => {
          if (clientGone) return
          try {
            sink.enqueue(enc.encode(`: ping\n\n`))
          } catch {
            clientGone = true
          }
        }, 15000)

        // Parse the body; a bad body ends the stream with an error event. The
        // in-site picker may attach a `target` (element/text the user pointed at).
        let message = ""
        let target: ChatTarget | undefined
        try {
          const body = (await req.json()) as { message?: string; target?: ChatTarget }
          message = (body.message || "").trim()
          if (body.target && typeof body.target === "object") target = sanitizeChatTarget(body.target)
        } catch {
          /* handled below */
        }
        if (!message) {
          send({ kind: "error", message: "Message is required" } satisfies ChatEvent)
          clearInterval(heartbeat)
          sink.close()
          return
        }

        try {
          const assistant = await controller.runTurn({
            siteName: name,
            userMessage: message,
            onEvent: (e: ChatEvent) => send(e),
            deployedBy,
            target,
          })
          send({ kind: "done", message: assistant } satisfies ChatEvent)
        } catch (err) {
          if (err instanceof ChatBusyError || err instanceof ChatUnavailableError) {
            send({ kind: "error", message: err.message } satisfies ChatEvent)
          } else {
            // The turn already persisted an error message via the controller for
            // in-turn failures; this catch is for unexpected throws. Resync via
            // history will still show whatever was persisted.
            const m = err instanceof Error ? err.message : "Chat failed"
            send({ kind: "error", message: m } satisfies ChatEvent)
          }
        } finally {
          clearInterval(heartbeat)
          try {
            sink.close()
          } catch {
            /* already closed */
          }
        }
      },
      cancel() {
        // Client disconnected. Intentionally do NOT abort the turn — it finishes
        // server-side and the result is persisted for the next history fetch.
      },
    })

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    })
  }

  private async handleDeploySite(name: string, req: Request, scope: Scope): Promise<Response> {
    // Validate upload
    const contentType = req.headers.get("Content-Type") || ""
    if (!contentType.includes("application/zip")) {
      return this.error("Expected application/zip body", 400)
    }
    const zipData = new Uint8Array(await req.arrayBuffer())
    if (zipData.length === 0) return this.error("Empty upload", 400)
    if (zipData.length > this.config.maxUploadSize) {
      return this.error("Upload too large", 413)
    }
    return this.deploySiteZip(name, zipData, req, scope)
  }

  // Deploy an uploaded site archive (one request or reassembled parts). `req`
  // carries the caller and the optional X-Expected-Version header.
  private async deploySiteZip(name: string, zipData: Uint8Array, req: Request, scope: Scope): Promise<Response> {
    // Entry count and declared expanded size, from the central directory only.
    const zipProblem = this.zipError(() => checkZipDeclared(zipData, this.zipLimits))
    if (zipProblem) return zipProblem

    // Fail fast before any state mutation so a Docker outage never leaves an
    // orphaned "pending" site with extracted code but no container.
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)

    const deployedBy = this.requestUser(req)

    // Create metadata on first deploy (generates superuser creds).
    let site = this.storage.get(name)
    if (site?.status === "stopped") return this.stoppedError("site", name, scope)

    const conflict = this.checkExpectedVersion(req, site)
    if (conflict) return conflict

    if (!site) {
      try {
        site = this.createSiteRecord(name, scope)
      } catch (err) {
        return this.error((err as Error).message, 400)
      }
    }

    try {
      const info = await this.runSiteDeploy(site, zipData, deployedBy, undefined, scope)
      return this.json(info)
    } catch (err) {
      // A rejected archive is caught before the live code is touched.
      const zipProblem = this.zipErrorResponse(err)
      if (zipProblem) return zipProblem
      this.storage.update(name, { status: "failed" })
      const message = err instanceof Error ? err.message : "Failed to deploy site"
      return this.error(message, 500)
    }
  }

  // Recreate a site's container from its stored record after a metadata change.
  // A site that was never deployed (no container) just keeps the change. A
  // failed start leaves no container, so the site is marked failed.
  private async restartSiteContainer(site: Site): Promise<void> {
    if (!this.docker.isAvailable() || !this.docker.containerExists(site.name)) return
    try {
      const containerId = await this.startSiteContainer(site)
      this.storage.update(site.name, { containerId, status: "running" })
    } catch (err) {
      this.storage.update(site.name, { status: "failed" })
      throw err
    }
  }

  // A new site's metadata (generates superuser creds), before any code or
  // container exists. Throws on an invalid name.
  private createSiteRecord(name: string, scope: Scope): Site {
    assertValidNewName(this.tenants.displayName(name, scope))
    return this.storage.create({
      name,
      domains: [],
      pocketbaseVersion: POCKETBASE_VERSION,
      status: "pending",
      size: 0,
      superuserEmail: `admin@${this.tenants.host(name)}`,
      superuserPassword: crypto.randomUUID().replace(/-/g, ""),
    })
  }

  // Deploy core, shared by the zip-upload route and the MCP share endpoint:
  // extract merged code (archives previous version; never touches pb_data),
  // pull the site's own PocketBase image, (re)create the container, and
  // persist the new version. Throws on failure — callers own status-failed bookkeeping.
  private async runSiteDeploy(
    site: Site,
    zipData: Uint8Array,
    deployedBy?: string,
    message?: string,
    scope: Scope = this.tenants.ownerOf(site.name)
  ): Promise<SiteInfo> {
    let updated: Site
    try {
      const { size, version } = await this.storage.extractCode(site.name, zipData)

      await this.docker.pull(pocketbaseImage(site.pocketbaseVersion))
      const containerId = await this.startSiteContainer(site)

      updated = this.storage.update(site.name, {
        status: "running",
        containerId,
        size,
        version,
        deployedAt: new Date().toISOString(),
        deployedBy,
        // Always set (even to undefined) so the current version's message
        // reflects THIS deploy rather than lingering from the previous one.
        message,
      })!
    } catch (err) {
      this.pager?.notify({
        title: `Site '${site.name}' deploy failed`,
        message: err instanceof Error ? err.message : String(err),
        url: this.storage.toInfo(site, this.tenants).url,
      })
      throw err
    }
    // Refresh the card preview in the background — deploy stays fast.
    this.captureThumbnail(updated.name, this.siteInternalUrl(updated.name))
    const info = this.storage.toInfo(updated, this.tenants, scope)
    this.pager?.notify({
      title: `Site '${site.name}' deployed`,
      message: [`v${updated.version}`, deployedBy && `by ${deployedBy}`, message].filter(Boolean).join(" · "),
      url: info.url,
    })
    this.ranking?.report({ user: deployedBy, version: String(updated.version), url: info.url })
    return info
  }

  // Narrow surface for a scoped share-code credential: it may only download or
  // (re)deploy its own site. Anything else — other sites, apps, admin creds,
  // delete/rename/domains — is refused.
  private async handleScopedRequest(grant: ShareGrant, path: string, req: Request, scope: Scope): Promise<Response> {
    // Path names are as seen from the host's scope; the grant holds a key.
    const isOwn = (name: string) => this.tenants.resolve(name, scope) === grant.site
    const shown = this.tenants.displayName(grant.site, scope)
    const notAllowed = () =>
      this.error(`This share code can only download or deploy the site '${shown}'`, 403)

    const siteMatch = path.match(/^\/sites\/([a-z0-9-]+)$/)
    if (siteMatch) {
      if (!isOwn(siteMatch[1]!)) return this.error("This share code is not valid for that site", 403)
      if (req.method === "POST") return this.handleScopedDeploy(grant, req, scope)
      if (req.method === "GET") return this.handleGetSite(grant.site, scope)
      return notAllowed()
    }

    const uploadRoute = this.matchUploadRoute(path)
    if (uploadRoute) {
      if (!isOwn(uploadRoute.site)) return this.error("This share code is not valid for that site", 403)
      return this.handleUploadRoute(uploadRoute, req, grant.site, grant.id, (zip) => this.scopedDeployZip(grant, zip, req, scope))
    }

    const downloadMatch = path.match(/^\/sites\/([a-z0-9-]+)\/download$/)
    if (downloadMatch) {
      if (!isOwn(downloadMatch[1]!)) return this.error("This share code is not valid for that site", 403)
      if (req.method === "GET") return this.handleDownloadSite(grant.site, new URL(req.url).searchParams.get("version"), scope)
      return notAllowed()
    }

    // In-site live editor surface (chat, stop, undo) — gated ONCE so classic
    // share/CLI codes can't reach any of it, and a new edit route can't
    // accidentally ship ungated. Clear-history (DELETE /chat) is deliberately
    // absent — the transcript is the owner's audit trail.
    if (isEditKind(grant)) {
      const editMatch = path.match(/^\/sites\/([a-z0-9-]+)\/(chat|chat\/stop|rollback)$/)
      if (editMatch) {
        if (!isOwn(editMatch[1]!)) return this.error("This link is not valid for that site", 403)
        const route = editMatch[2]
        if (route === "chat" && req.method === "GET") return this.handleGetSiteChat(grant.site)
        if (route === "chat" && req.method === "POST") {
          if (this.grants.capReached(grant)) {
            return this.error("This editing session has reached its change limit — ask for a new link.", 429)
          }
          this.grants.bumpTurns(grant.id)
          const attribution = grant.label ? `${grant.label} via edit link` : "edit link"
          return this.handleSiteChat(grant.site, req, attribution)
        }
        if (route === "chat/stop" && req.method === "POST") return this.handleStopSiteChat(grant.site)
        if (route === "rollback" && req.method === "POST") return this.handleScopedRollback(grant, req)
        return notAllowed()
      }
    }

    return notAllowed()
  }

  // Deploy an invitee's uploaded code under a scoped share code. The upload is
  // merged with the site's current backend (preserved unless the grant allows
  // backend edits), then deployed via the shared core; the deploy is attributed
  // to the grant label and counts against the grant's budget.
  // Optimistic concurrency control: a deploy carrying X-Expected-Version is
  // rejected if someone else deployed since that version, instead of
  // silently overwriting their changes. Returns the 409, or null to proceed.
  // Parse a chunked-upload path: /sites/:name/uploads[/:id[/deploy|/parts/:n]].
  private matchUploadRoute(path: string): { site: string; id?: string; action?: "deploy" | "part"; index?: number } | null {
    const m = path.match(/^\/sites\/([a-z0-9-]+)\/uploads(?:\/(upl_[a-f0-9]+)(?:\/(deploy)|\/parts\/([0-9]+))?)?$/)
    if (!m) return null
    return {
      site: m[1]!,
      ...(m[2] ? { id: m[2] } : {}),
      ...(m[3] ? { action: "deploy" as const } : m[4] !== undefined ? { action: "part" as const, index: Number(m[4]) } : {}),
    }
  }

  // Chunked upload of a deploy archive, for a proxy that caps request bodies.
  // Uploads are bound to the site key and, for share codes, to the grant.
  private async handleUploadRoute(
    route: { site: string; id?: string; action?: "deploy" | "part"; index?: number },
    req: Request,
    siteKey: string,
    grantId: string | undefined,
    deploy: (zipData: Uint8Array) => Promise<Response>
  ): Promise<Response> {
    // POST /sites/:name/uploads {size, partSize, sha256?} - open an upload
    if (!route.id) {
      if (req.method !== "POST") return this.error("Method not allowed", 405)
      let body: { size?: unknown; partSize?: unknown; sha256?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return this.error("Expected a JSON body {size, partSize, sha256}", 400)
      }
      const size = Number(body.size)
      if (Number.isFinite(size) && size > this.config.maxUploadSize) {
        const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`
        return this.error(`Upload too large: ${mb(size)} is over this server's ${mb(this.config.maxUploadSize)} limit (SITEIO_MAX_UPLOAD_SIZE)`, 413)
      }
      try {
        const meta = this.uploads.create({
          site: siteKey,
          ...(grantId ? { grant: grantId } : {}),
          size,
          partSize: Number(body.partSize),
          ...(typeof body.sha256 === "string" ? { sha256: body.sha256 } : {}),
        })
        return this.json({ uploadId: meta.id, partSize: meta.partSize, parts: meta.parts })
      } catch (err) {
        if (err instanceof ValidationError) return this.error(err.message, 400)
        throw err
      }
    }

    const meta: UploadMeta | null = this.uploads.get(route.id)
    if (!meta || meta.site !== siteKey || meta.grant !== grantId) return this.error("Upload not found", 404)

    // DELETE /sites/:name/uploads/:id - abandon it
    if (!route.action) {
      if (req.method !== "DELETE") return this.error("Method not allowed", 405)
      this.uploads.remove(meta.id)
      return this.json({ removed: true })
    }

    // PUT /sites/:name/uploads/:id/parts/:n - one part (raw bytes)
    if (route.action === "part") {
      if (req.method !== "PUT") return this.error("Method not allowed", 405)
      const data = new Uint8Array(await req.arrayBuffer())
      try {
        this.uploads.putPart(meta, route.index!, data)
      } catch (err) {
        if (err instanceof ValidationError) return this.error(err.message, 400)
        throw err
      }
      return this.json({ received: route.index, bytes: data.length })
    }

    // POST /sites/:name/uploads/:id/deploy - reassemble, then the normal deploy
    if (req.method !== "POST") return this.error("Method not allowed", 405)
    let zipData: Uint8Array
    try {
      zipData = this.uploads.assemble(meta)
    } catch (err) {
      if (err instanceof ValidationError) return this.error(err.message, 400)
      throw err
    }
    try {
      return await deploy(zipData)
    } finally {
      // Whatever the outcome, the parts are no longer needed: a retry re-uploads.
      this.uploads.remove(meta.id)
    }
  }

  private checkExpectedVersion(req: Request, site: Site | null): Response | null {
    const expectedVersionHeader = req.headers.get("X-Expected-Version")
    if (expectedVersionHeader === null) return null
    const expectedVersion = parseInt(expectedVersionHeader, 10)
    if (isNaN(expectedVersion) || site?.version === undefined || site.version === expectedVersion) return null
    return this.error(
      `Version conflict: expected v${expectedVersion} but server has v${site.version}. Someone else deployed since your last push.`,
      409,
      "version_conflict"
    )
  }

  // The response for a rejected upload archive: 413 over the limits, 400 when
  // unreadable. Null for any other error.
  private zipErrorResponse(err: unknown): Response | null {
    if (err instanceof ZipLimitError) return this.error(err.message, 413)
    if (err instanceof InvalidZipError) return this.error(err.message, 400)
    return null
  }

  // Run `fn` and map a rejected archive to its response (see zipErrorResponse);
  // other errors propagate. Null when `fn` succeeds.
  private zipError(fn: () => void): Response | null {
    try {
      fn()
      return null
    } catch (err) {
      const res = this.zipErrorResponse(err)
      if (res) return res
      throw err
    }
  }

  private async handleScopedDeploy(grant: ShareGrant, req: Request, scope: Scope): Promise<Response> {
    const contentType = req.headers.get("Content-Type") || ""
    if (!contentType.includes("application/zip")) return this.error("Expected application/zip body", 400)
    const zipData = new Uint8Array(await req.arrayBuffer())
    if (zipData.length === 0) return this.error("Empty upload", 400)
    if (zipData.length > this.config.maxUploadSize) return this.error("Upload too large", 413)
    return this.scopedDeployZip(grant, zipData, req, scope)
  }

  // Deploy an archive through a share code (one request or reassembled parts):
  // merged with the site's current code according to the grant.
  private async scopedDeployZip(grant: ShareGrant, zipData: Uint8Array, req: Request, scope: Scope): Promise<Response> {
    const name = grant.site
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (site.status === "stopped") return this.stoppedError("site", name, scope)
    const conflict = this.checkExpectedVersion(req, site)
    if (conflict) return conflict
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)

    let unzipped: Record<string, Uint8Array>
    const zipProblem = this.zipError(() => { unzipped = safeUnzip(zipData, this.zipLimits) })
    if (zipProblem) return zipProblem

    try {
      const incoming: Record<string, Uint8Array> = {}
      for (const [k, v] of Object.entries(unzipped!)) {
        if (!k.endsWith("/")) incoming[k] = v
      }
      const merged = mergeScopedDeploy({
        incoming,
        currentCodePath: this.storage.getCodePath(name),
        allowBackend: !!grant.allowBackend,
      })
      const mergedZip = zipSync(merged, { level: 6 })
      const info = await this.runSiteDeploy(site, mergedZip, grant.label || "shared link", undefined, scope)
      this.grants.touch(grant.id)
      return this.json(info)
    } catch (err) {
      this.storage.update(name, { status: "failed" })
      const message = err instanceof Error ? err.message : "Failed to deploy site"
      return this.error(message, 500)
    }
  }

  // Invoked by the /mcp deploy_site tool. The zip is pre-merged (invitee's web
  // root + the site's existing backend dirs), so this is a straight deploy.
  // `message` is the invitee's change description, recorded in the site history.
  private async deploySiteViaGrant(
    siteName: string,
    zipData: Uint8Array,
    deployedBy: string,
    message: string
  ): Promise<SiteInfo> {
    const site = this.storage.get(siteName)
    if (!site) throw new Error(`Site "${siteName}" no longer exists`)
    if (site.status === "stopped") throw new Error(this.stoppedMessage("site", siteName, this.tenants.ownerOf(siteName)))
    if (!this.docker.isAvailable()) throw new Error("Docker is not available")
    try {
      return await this.runSiteDeploy(site, zipData, deployedBy, message)
    } catch (err) {
      this.storage.update(siteName, { status: "failed" })
      throw err
    }
  }

  // SSRF-guarded, size-capped fetch backing the write_url MCP tool. Rejects
  // non-public targets, refuses redirects (so a public URL can't bounce to an
  // internal one), and enforces a timeout + max body size.
  private async fetchExternalAsset(url: string): Promise<Uint8Array> {
    await assertSafePublicUrl(url)
    const maxBytes = 25 * 1024 * 1024 // aligns with StagingStore's per-file cap
    let res: Response
    try {
      res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000) })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new ValidationError(`Could not fetch URL: ${msg}`)
    }
    if (!res.ok) throw new ValidationError(`Fetch failed: ${res.status} ${res.statusText}`)
    const declared = Number(res.headers.get("content-length") || "0")
    if (declared && declared > maxBytes) throw new ValidationError(`Remote file too large (max ${maxBytes} bytes)`)
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.length > maxBytes) throw new ValidationError(`Remote file too large (max ${maxBytes} bytes)`)
    return buf
  }

  // Share-grant (MCP link) handlers

  private async handleCreateGrant(name: string, req: Request, scope: Scope): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (this.platformPathsOff(name)) return this.error(PLATFORM_PATHS_OFF, 400)
    try {
      const body = (await req.json().catch(() => ({}))) as {
        allowBackend?: boolean
        label?: string
      }
      const input: CreateGrantInput = {
        site: name,
        allowBackend: body.allowBackend,
        label: body.label,
      }
      const { grant, token } = this.grants.create(input)

      // Prefer the site's own custom domain as the primary sharing host — that's
      // the site's real identity — and keep the platform subdomain as a fallback
      // (in case the custom domain's DNS/cert isn't ready yet). The CLI login
      // token points at the same primary host's scoped REST channel; either host
      // works, since the agent resolves the host to the site.
      const subdomain = this.tenants.host(name)
      const customs = this.storage.customDomains(site, this.tenants)
      const primaryHost = customs[0] ?? subdomain
      const cliToken = encodeToken(`https://${primaryHost}/_siteio`, token)
      return this.json({
        grant: { ...this.grants.toInfo(grant), site: this.tenants.displayName(name, scope) },
        url: `https://${primaryHost}/mcp`,
        code: token,
        cliToken,
        ...(primaryHost !== subdomain ? { fallbackUrl: `https://${subdomain}/mcp` } : {}),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to create share link"
      return this.error(message, 400)
    }
  }

  // Share and edit links are served on the platform paths, which a tenant can
  // turn off: its sites would answer them themselves, so a link would dead-end.
  private platformPathsOff(key: string): boolean {
    return this.tenants.ownerOf(key)?.platformPaths === false
  }

  private handleListGrants(name: string, scope: Scope): Response {
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    const site = this.tenants.displayName(name, scope)
    return this.json(this.grants.listForSite(name).map((g) => ({ ...this.grants.toInfo(g), site })))
  }

  private handleRevokeGrant(name: string, id: string): Response {
    const grant = this.grants.get(id)
    if (!grant || grant.site !== name) return this.error("Share link not found", 404)
    this.revokeGrant(id)
    return this.json({ revoked: true })
  }

  // Revoke a grant everywhere: the grant itself, its staged uploads, and any
  // OAuth access tokens leased on it, so live connectors stop at once.
  private revokeGrant(id: string): void {
    this.grants.revoke(id)
    this.staging.remove(id)
    this.oauth.revokeTokensForGrant(id)
  }

  // In-site live editor: mint a one-time, TTL'd code carried in the editor-shell
  // URL fragment. Always targets the *platform* subdomain (never a custom/CDN
  // domain) so edge cache can't serve stale bytes over a fresh deploy (§3.8).
  private async handleCreateEditLink(name: string, req: Request): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (this.platformPathsOff(name)) return this.error(PLATFORM_PATHS_OFF, 400)
    if (site.version === undefined) {
      return this.error("Deploy the site once before creating an edit link", 400)
    }
    // No point handing out a link that dead-ends at "Chat is not configured".
    if (!this.chatController) return this.error("Chat is not configured on this agent", 400)

    const body = (await req.json().catch(() => ({}))) as { label?: string }
    const { grant, token } = this.grants.createEdit({
      site: name,
      ttlMs: EDIT_CODE_TTL_MS,
      label: body.label,
      versionAtStart: site.version,
      maxTurns: EDIT_MAX_TURNS,
    })

    // The platform subdomain (never a custom/CDN domain) — the single source
    // of truth for the site URL (§3.8).
    const subdomain = this.tenants.host(name)
    const created: EditLinkCreated = {
      grant: this.grants.toInfo(grant),
      url: `https://${subdomain}/_siteio/edit#${token}`,
      code: token,
      expiresAt: grant.expiresAt!,
    }
    return this.json(created)
  }

  // Revoke every outstanding edit code + session for a site (revoke cascades
  // code→session in the store). Used by `sites edit --revoke`.
  private handleRevokeEditLinks(name: string): Response {
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    const edits = this.grants.listEditForSite(name)
    let revoked = 0
    for (const g of edits) {
      if (g.revoked) continue
      this.revokeGrant(g.id)
      revoked++
    }
    return this.json({ revoked })
  }

  // Cookie-session auth for the in-site editor, valid only on the /_siteio
  // channel (never the api host). Resolves the HttpOnly cookie to a live
  // edit-session grant.
  private authenticateEditCookie(req: Request): { kind: "grant"; grant: ShareGrant } | null {
    const token = readCookie(req, EDIT_SESSION_COOKIE)
    if (!token) return null
    const grant = this.grants.resolveByToken(token)
    if (grant && grant.kind === "edit-session") return { kind: "grant", grant }
    return null
  }

  private requestIsHttps(req: Request): boolean {
    if (req.headers.get("x-forwarded-proto") === "https") return true
    try {
      return new URL(req.url).protocol === "https:"
    } catch {
      return false
    }
  }

  // Exchange a one-time edit code for a cookie-borne session (the "Start editing"
  // gesture). Deliberately synchronous from the token resolve through the cookie
  // set — the body is parsed FIRST — so two concurrent exchanges can't interleave
  // and end up with two live sessions. Re-exchanging a still-live code recovers a
  // lost cookie (closed tab): the prior session is revoked, a fresh one minted.
  private async handleEditSessionExchange(site: string, req: Request): Promise<Response> {
    if (!this.chatController) {
      return this.error("The live editor isn't available on this site.", 400, "not_configured")
    }
    let code = ""
    try {
      const body = (await req.json()) as { code?: string }
      code = (body.code || "").trim()
    } catch {
      /* handled below */
    }
    if (!code) return this.error("Missing edit code.", 400, "invalid")

    // --- no await from here to the cookie set (single-active-session guard) ---
    const grant = this.grants.resolveByToken(code)
    if (!grant || grant.kind !== "edit") {
      return this.error("This editing link has expired or is no longer valid.", 401, "invalid")
    }
    if (grant.site !== site) {
      return this.error("This editing link isn't valid for this site.", 403, "invalid")
    }
    // Single active session: drop any prior session derived from this code.
    this.revokeEditSessionsFor(grant.id)
    this.grants.consume(grant.id)
    const { token: sessionToken, grant: session } = this.grants.createEditSession(grant, EDIT_SESSION_TTL_MS)

    const maxAge = Math.max(1, Math.floor((Date.parse(session.expiresAt!) - Date.now()) / 1000))
    const cookie =
      `${EDIT_SESSION_COOKIE}=${sessionToken}; Path=/_siteio; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` +
      (this.requestIsHttps(req) ? "; Secure" : "")
    // The shell derives the framed site URL from its own origin (the link always
    // opens on the platform subdomain), so we only return session metadata.
    const data = { expiresAt: session.expiresAt, versionAtStart: session.versionAtStart }
    return jsonResponse(data, 200, { "Set-Cookie": cookie })
  }

  // Revoke the (invisible) sessions derived from an edit code, without touching
  // the code itself — so a lost-cookie re-exchange stays possible within TTL.
  private revokeEditSessionsFor(codeId: string): void {
    for (const g of this.grants.list()) {
      if (g.kind === "edit-session" && g.parentId === codeId && !g.revoked) this.revokeGrant(g.id)
    }
  }

  // Serve the editor shell (unauthenticated, inert). Anti-clickjacking: the shell
  // itself must never be framed (it holds the session cookie); it does the
  // framing. The shared chat transport is inlined (the shell lives on the site
  // host, not the /ui asset host). String replacers avoid `$`-token surprises.
  private serveEditorShell(site: string): Response {
    const html = EDITOR_SHELL_HTML.replace(/__SITE_NAME__/g, () => site)
      .replace("/*__CHAT_CORE__*/", () => CHAT_CORE_JS)
      .replace("/*__PICKER_JS__*/", () => PICKER_JS)
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "frame-ancestors 'none'",
        "X-Frame-Options": "DENY",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    })
  }

  // Traefik labels for a site's container.
  //
  // A site with no custom domain keeps the single `siteio-<name>` router on its
  // platform subdomain. Once custom domains exist they take that router over,
  // and the platform subdomain moves to its own `-canonical` router carrying an
  // `X-Robots-Tag: noindex` header: the same bytes on two hostnames otherwise
  // get indexed twice, and the custom domain is the one that should rank.
  //
  // The subdomain deliberately keeps *serving* rather than redirecting — the
  // in-site live editor frames it precisely because it bypasses any CDN in
  // front of the custom domain (see handleCreateEditLink), and it is the
  // documented fallback host for MCP share links and scoped CLI tokens.
  // `/mcp` and `/_siteio` never reach these routers anyway: the file-provider
  // `mcp-router` siphons them to the agent at priority 1000 (traefik.ts).
  private buildSiteRoutingLabels(site: Site): Record<string, string> {
    const name = site.name
    const primary = this.tenants.host(name)
    const customs = this.storage.customDomains(site, this.tenants)
    const containerName = this.docker.containerName(name)

    const labels = this.docker.buildTraefikLabels(name, customs.length > 0 ? customs : [primary], 8090)
    // With more than one router on the container, the service each router
    // targets has to be named explicitly.
    labels[`traefik.http.routers.${containerName}.service`] = containerName

    const cacheMiddleware = `${containerName}-cache`
    labels[`traefik.http.routers.${containerName}.middlewares`] = cacheMiddleware
    labels[`traefik.http.middlewares.${cacheMiddleware}.headers.customresponseheaders.Cache-Control`] =
      "no-cache, max-age=0, must-revalidate"
    labels[`traefik.http.middlewares.${cacheMiddleware}.headers.customresponseheaders.Pragma`] = "no-cache"
    labels[`traefik.http.middlewares.${cacheMiddleware}.headers.customresponseheaders.Expires`] = "0"

    if (customs.length > 0) {
      const canonicalRouter = `${containerName}-canonical`
      const noindexMiddleware = `${containerName}-noindex`
      labels[`traefik.http.routers.${canonicalRouter}.rule`] = `Host(\`${primary}\`)`
      labels[`traefik.http.routers.${canonicalRouter}.entrypoints`] = "websecure"
      labels[`traefik.http.routers.${canonicalRouter}.tls.certresolver`] = "letsencrypt"
      labels[`traefik.http.routers.${canonicalRouter}.service`] = containerName
      labels[`traefik.http.routers.${canonicalRouter}.middlewares`] = `${cacheMiddleware},${noindexMiddleware}`
      labels[`traefik.http.middlewares.${noindexMiddleware}.headers.customresponseheaders.X-Robots-Tag`] =
        "noindex, nofollow"
    }

    return labels
  }

  // (Re)create the site's container: remove any existing one, then run the
  // pinned image with Traefik labels for all its hostnames. Used by deploy,
  // rollback, domain updates, and rename — anything that invalidates the
  // container's bind mounts or routing labels.
  //
  // Two routers once the site has custom domains (see buildSiteRoutingLabels):
  // the custom domains are the site's public identity, the platform subdomain
  // still serves but is kept out of search indexes.
  private async startSiteContainer(site: Site): Promise<string> {
    const name = site.name
    this.docker.ensureNetwork()
    if (this.docker.containerExists(name)) await this.docker.remove(name)

    const labels = this.buildSiteRoutingLabels(site)

    // User env first: the agent's own superuser vars always win.
    const env: Record<string, string> = {
      ...site.env,
      POCKET_SUPERUSER_EMAIL: site.superuserEmail!,
      POCKET_SUPERUSER_PASSWORD: site.superuserPassword!,
    }

    // Ensure the pb_data dir exists before building the volume mount.
    mkdirSync(this.storage.getDataPath(name), { recursive: true, mode: 0o755 })

    return this.docker.run({
      name,
      image: pocketbaseImage(site.pocketbaseVersion),
      internalPort: 8090,
      env,
      volumes: [
        { name: this.storage.getCodePath(name), mountPath: "/pb-code", readonly: true },
        { name: this.storage.getDataPath(name), mountPath: "/pb-data" },
      ],
      restartPolicy: "unless-stopped",
      network: "siteio-network",
      labels,
    })
  }

  // Upgrade a site to this agent's PocketBase version. PocketBase migrates
  // pb_data on boot and that is one-way, so: snapshot pb_data with the
  // container stopped, boot the new image, and if it doesn't come up, put the
  // snapshot back and restart on the old version.
  private async handleUpgradeSite(name: string, scope: Scope): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (site.status === "stopped") return this.stoppedError("site", name, scope)
    const from = site.pocketbaseVersion
    const to = POCKETBASE_VERSION
    if (from === to) {
      return this.json({ from, to, upgraded: false, site: this.storage.toInfo(site, this.tenants, scope) })
    }
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)

    try {
      // Pull before touching anything so a missing image leaves the site as is.
      await this.docker.pull(pocketbaseImage(to))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return this.error(`Failed to pull ${pocketbaseImage(to)}: ${message}`, 500)
    }

    await this.docker.remove(name)
    const backup = this.storage.backupData(name, from)
    try {
      const upgraded = this.storage.update(name, { pocketbaseVersion: to })!
      const containerId = await this.startSiteContainer(upgraded)
      this.storage.update(name, { containerId })
      await this.waitForSiteStarted(name)
      const updated = this.storage.update(name, { status: "running" })!
      return this.json({ from, to, upgraded: true, backup, site: this.storage.toInfo(updated, this.tenants, scope) })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      const logs = await this.docker.logs(name, 50).catch(() => "")
      try {
        await this.docker.remove(name)
        this.storage.restoreData(name, backup)
        const reverted = this.storage.update(name, { pocketbaseVersion: from })!
        const containerId = await this.startSiteContainer(reverted)
        this.storage.update(name, { containerId, status: "running" })
      } catch (restoreErr) {
        this.storage.update(name, { status: "failed" })
        const restoreReason = restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
        return this.error(
          `Upgrade to ${to} failed (${reason}) AND restoring ${from} failed (${restoreReason}). pb_data snapshot: ${backup}`,
          500
        )
      }
      return this.error(`Upgrade to ${to} failed, site restored to ${from}: ${reason}\n${logs}`, 500)
    }
  }

  // A stopped site or app takes no deploy until `start`. Callers check this
  // before any try/catch that marks the item "failed": that would lose it.
  private stoppedMessage(kind: "site" | "app", key: string, scope: Scope): string {
    const shown = this.tenants.displayName(key, scope)
    return `${kind === "site" ? "Site" : "App"} '${shown}' is stopped; run 'siteio ${kind}s start ${shown}' first`
  }

  private stoppedError(kind: "site" | "app", key: string, scope: Scope): Response {
    return this.error(this.stoppedMessage(kind, key, scope), 409, "stopped")
  }

  // Take a site offline: remove its container (code, pb_data and history
  // stay), so Traefik has no route and no restart policy can revive it.
  private async handleStopSite(name: string, req: Request, scope: Scope): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (site.status === "stopped") return this.error(`Site '${this.tenants.displayName(name, scope)}' is already stopped`, 409)
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)
    try {
      if (this.docker.containerExists(name)) await this.docker.remove(name)
    } catch (err) {
      return this.error(err instanceof Error ? err.message : "Failed to stop site", 500)
    }
    const updated = this.storage.update(name, { status: "stopped", containerId: undefined })!
    this.pageSite(updated, "stopped", this.requestUser(req))
    return this.json(this.storage.toInfo(updated, this.tenants, scope))
  }

  // Bring a stopped site back from its stored record, so domain, env and
  // rename changes made while it was stopped apply now.
  private async handleStartSite(name: string, req: Request, scope: Scope): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (site.status !== "stopped") return this.error(`Site '${this.tenants.displayName(name, scope)}' is not stopped`, 409)
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)
    try {
      const containerId = await this.startSiteContainer(site)
      const updated = this.storage.update(name, { status: "running", containerId })!
      this.pageSite(updated, "started", this.requestUser(req))
      return this.json(this.storage.toInfo(updated, this.tenants, scope))
    } catch (err) {
      this.storage.update(name, { status: "failed" })
      return this.error(err instanceof Error ? err.message : "Failed to start site", 500)
    }
  }

  // How long a freshly (re)created site container gets to finish PocketBase's
  // boot-time migrations and start serving.
  siteStartTimeoutMs = 120_000

  // PocketBase logs "Server started at" once migrations ran and it listens.
  private async waitForSiteStarted(name: string): Promise<void> {
    const deadline = Date.now() + this.siteStartTimeoutMs
    for (;;) {
      if ((await this.docker.logs(name, 200)).includes("Server started at")) return
      if (!this.docker.isRunning(name)) throw new Error("PocketBase exited during startup")
      if (Date.now() >= deadline) throw new Error(`PocketBase did not start within ${this.siteStartTimeoutMs / 1000}s`)
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  private handleGetSiteHistory(name: string): Response {
    if (!this.storage.exists(name)) return this.error("Site not found", 404)
    return this.json(this.storage.getHistory(name))
  }

  private async handleRollbackSite(name: string, req: Request, scope: Scope): Promise<Response> {
    try {
      const body = (await req.json()) as { version: number }
      if (!body.version || typeof body.version !== "number") {
        return this.error("Version number is required")
      }
      return await this.runRollback(name, body.version, this.requestUser(req), scope)
    } catch (err) {
      if (err instanceof SyntaxError) return this.error("Invalid request body")
      const message = err instanceof Error ? err.message : "Failed to rollback"
      return this.error(message, 500)
    }
  }

  // Rollback core, shared by the god route and the edit-session undo route.
  private async runRollback(name: string, version: number, deployedBy?: string, scope: Scope = null): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)
    if (site.status === "stopped") return this.stoppedError("site", name, scope)
    if (!this.docker.isAvailable()) return this.error("Docker is not available", 500)
    try {
      const restored = this.storage.restoreVersion(name, version)
      if (!restored) return this.error(`Version ${version} not found in history`, 404)

      const containerId = await this.startSiteContainer(site)
      const updated = this.storage.update(name, {
        status: "running",
        containerId,
        size: restored.size,
        version: restored.version,
        deployedAt: new Date().toISOString(),
        deployedBy,
      })!
      return this.json(this.storage.toInfo(updated, this.tenants, scope))
    } catch (err) {
      this.storage.update(name, { status: "failed" })
      const message = err instanceof Error ? err.message : "Failed to rollback"
      return this.error(message, 500)
    }
  }

  // Edit-session undo: roll a site back to an earlier version. Bounded to the
  // session's own changes — the target must be ≥ the version the link was minted
  // at, so a client can undo their edits but can't rewind the site past where
  // their session began.
  private async handleScopedRollback(grant: ShareGrant, req: Request): Promise<Response> {
    let version = 0
    try {
      const body = (await req.json()) as { version?: number }
      version = typeof body.version === "number" ? body.version : 0
    } catch {
      return this.error("Invalid request body")
    }
    if (!version) return this.error("Version number is required")
    if (grant.versionAtStart !== undefined && version < grant.versionAtStart) {
      return this.error(`You can only undo changes made in this session (back to v${grant.versionAtStart}).`, 403)
    }
    return this.runRollback(grant.site, version, grant.label || "edit link")
  }

  private async handleUpdateSiteDomains(name: string, req: Request, caller: Caller): Promise<Response> {
    const scope = caller.scope
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)

    try {
      const body = (await req.json()) as { domains?: string[] }
      if (!body.domains || !Array.isArray(body.domains)) {
        return this.error("'domains' array is required")
      }

      const domains = normalizeDomains(body.domains)
      const violation = this.customDomainsViolation("site", name, domains, caller)
      if (violation) return this.error(violation)

      const updated = this.storage.update(name, { domains })!

      // Recreate the container so Traefik picks up the new host rules.
      await this.restartSiteContainer(updated)

      return this.json(this.storage.toInfo(this.storage.get(name)!, this.tenants, scope))
    } catch (err) {
      if (err instanceof SyntaxError) return this.error("Invalid request body")
      if (err instanceof ValidationError) return this.error(err.message)
      const message = err instanceof Error ? err.message : "Failed to update domains"
      return this.error(message, 500)
    }
  }

  // Env vars for the site's PocketBase container (`$os.getenv` in pb_hooks).
  // Applied at once: a site with a container is recreated with the new env. A
  // site not deployed yet is created, so its first deploy starts with the env.
  private async handleUpdateSiteEnv(name: string, req: Request, scope: Scope): Promise<Response> {
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return this.error("Invalid request body")
    }
    const update = parseEnvUpdate(body)
    if (!update) return this.error("Body must be { env?, secrets?: { KEY: string }, unsetEnv?: string[] }")

    let before: Site
    let updated: Site
    try {
      assertValidSiteEnvKeys(update)
      before = this.storage.get(name) ?? this.createSiteRecord(name, scope)
      updated = this.storage.updateEnv(name, update)!
    } catch (err) {
      return this.error(err instanceof Error ? err.message : "Invalid env update")
    }

    // Nothing changed (e.g. the same value set again): keep the site running.
    if (!sameEnv(before, updated)) {
      try {
        await this.restartSiteContainer(updated)
      } catch (err) {
        return this.error(err instanceof Error ? err.message : "Failed to restart site", 500)
      }
    }
    return this.json(this.siteDetail(this.storage.get(name)!, scope))
  }

  // SiteInfo plus what only the site's owner sees: env without secret values.
  private siteDetail(site: Site, scope: Scope): SiteInfo {
    return {
      ...this.storage.toInfo(site, this.tenants, scope),
      env: publicEnv(site),
      ...(site.secretKeys?.length ? { secretKeys: site.secretKeys } : {}),
    }
  }

  private async handleRenameSite(name: string, req: Request, scope: Scope): Promise<Response> {
    const site = this.storage.get(name)
    if (!site) return this.error("Site not found", 404)

    try {
      const body = (await req.json()) as { newSubdomain?: string }
      if (!body.newSubdomain || typeof body.newSubdomain !== "string") {
        return this.error("'newSubdomain' is required")
      }

      const newName = body.newSubdomain.toLowerCase()
      if (body.newSubdomain !== newName) {
        return this.error("Name must contain only lowercase letters, numbers, and hyphens")
      }
      try {
        assertValidNewName(newName)
      } catch (err) {
        return this.error((err as Error).message)
      }
      // A rename never moves a site to another scope.
      const newKey = this.tenants.keyFor(newName, this.tenants.ownerOf(name))
      if (newKey === name) return this.error("New name is the same as the current one")
      if (this.storage.exists(newKey)) {
        return this.error(`'${newName}' already exists`)
      }

      // The container mounts site-code/<name> and site-data/<name> — it
      // must be gone before the directories move.
      const hadContainer = this.docker.isAvailable() && this.docker.containerExists(name)
      if (hadContainer) await this.docker.remove(name)

      const renamed = this.storage.rename(name, newKey)
      if (!renamed) return this.error("Failed to rename", 500)

      // Move the chat transcript alongside the site's other per-site trees.
      this.chats.rename(name, newKey)

      if (hadContainer) {
        const containerId = await this.startSiteContainer(renamed)
        this.storage.update(newKey, { containerId })
      }

      // The old preview is keyed by the old name and points at the old internal
      // URL — drop it and capture a fresh one under the new name.
      this.thumbnails?.delete(name)
      if (hadContainer) this.captureThumbnail(newKey, this.siteInternalUrl(newKey))

      return this.json(this.storage.toInfo(this.storage.get(newKey)!, this.tenants, scope))
    } catch (err) {
      if (err instanceof SyntaxError) return this.error("Invalid request body")
      const message = err instanceof Error ? err.message : "Failed to rename"
      return this.error(message, 500)
    }
  }

  // Test seam: exercise the router directly without binding a socket.
  // Sets the host header to "localhost" so the isApiRequest check passes.
  // Convert pre-merge static sites into site containers. Public so tests can
  // drive it without binding a socket via start().
  async migrateLegacy(): Promise<void> {
    if (!hasLegacySites(this.config.dataDir)) return

    console.log("> Legacy static sites detected — migrating to site containers...")
    const outcome = migrateLegacySites(this.config.dataDir, this.config.domain, this.storage, (m) => console.log(m))
    for (const s of outcome.skipped) {
      console.log(`> SKIPPED '${s.name}': ${s.reason}`)
    }
    if (outcome.migrated.length === 0) return

    if (!this.docker.isAvailable()) {
      console.log("> Docker is not available — migrated sites will start on their next deploy")
      return
    }

    // The shared nginx and oauth2-proxy containers belong to the old model.
    for (const legacy of ["nginx", "oauth2-proxy"]) {
      try {
        if (this.docker.containerExists(legacy)) await this.docker.remove(legacy)
      } catch {
        // best effort — a stale container is harmless, just unrouted
      }
    }

    try {
      await this.docker.pull(pocketbaseImage())
    } catch (err) {
      console.log(`> Failed to pull ${pocketbaseImage()} — migrated sites will start on their next deploy`)
      return
    }

    for (const name of outcome.migrated) {
      const site = this.storage.get(name)
      if (!site) continue
      try {
        const containerId = await this.startSiteContainer(site)
        this.storage.update(name, { status: "running", containerId })
        console.log(`> Site '${name}' is running`)
      } catch (err) {
        this.storage.update(name, { status: "failed" })
        const message = err instanceof Error ? err.message : String(err)
        console.log(`> Failed to start migrated site '${name}': ${message}`)
      }
    }
  }

  // A Traefik router key → the site or app it serves, for analytics. Sites carry
  // their last deployer as an owner hint; apps record none.
  private resolveAnalyticsKey(key: string): Resolved | null {
    const site = this.storage.get(key)
    if (site) return { kind: "site", name: key, ...(site.deployedBy ? { owner: site.deployedBy } : {}) }
    if (this.appStorage.exists(key)) return { kind: "app", name: key }
    return null
  }

  private pageAppFailure(app: App, error: string, by?: string): void {
    this.pager?.notify({
      title: `App '${app.name}' deploy failed`,
      message: [error, by && `by ${by}`].filter(Boolean).join(" · "),
      url: this.appStorage.url(app, this.tenants),
    })
  }

  private pageSite(site: Site, event: "stopped" | "started", by?: string): void {
    this.pager?.notify({
      title: `Site '${site.name}' ${event}`,
      message: [by && `by ${by}`, `on ${this.config.domain}`].filter(Boolean).join(" · "),
      url: this.storage.toInfo(site, this.tenants).url,
    })
  }

  private pageApp(app: App, event: "deployed" | "restarted" | "stopped" | "started", by?: string): void {
    const url = this.appStorage.url(app, this.tenants)
    this.pager?.notify({
      title: `App '${app.name}' ${event}`,
      message: [event === "deployed" && app.commitHash && `commit ${app.commitHash.slice(0, 7)}`, by && `by ${by}`, `on ${this.config.domain}`]
        .filter(Boolean)
        .join(" · "),
      url,
    })
    if (event === "deployed") {
      this.ranking?.report({ user: by, version: app.commitHash?.slice(0, 7) ?? app.image, url })
    }
  }

  // The site a host serves, or null when there is none or it is stopped: a
  // stopped site answers 404 everywhere, the agent's own routes included. A
  // tenant with platform paths off gets null too: Traefik sends those paths to
  // its sites, and this refuses any request that still reaches the agent.
  private liveHostContext(host: string): ReturnType<OAuthProvider["hostContext"]> {
    const ctx = this.oauthProvider.hostContext(host)
    if (!ctx || this.storage.get(ctx.site)?.status === "stopped") return null
    if (ctx.scope?.platformPaths === false) return null
    return ctx
  }

  isDeploying(name: string): boolean {
    return this.deploying.has(name)
  }

  async analyticsTickForTest(): Promise<void> {
    await this.analytics?.tick()
  }

  // `host` defaults to "localhost" so existing api-route tests pass the api gate;
  // MCP/OAuth tests pass a real site host (e.g. "blog.example.com").
  handleRequestForTest(req: Request, host = "localhost", peer = "127.0.0.1"): Promise<Response> {
    const headers = new Headers(req.headers)
    headers.set("host", host)
    return this.handleRequest(new Request(req.url, { method: req.method, headers, body: req.body }), peer)
  }

  async start(): Promise<void> {
    // Start Traefik (if enabled)
    if (this.traefik) {
      await this.traefik.start()
      this.traefik.updateDynamicConfig()
    }

    // One-time conversion of pre-merge shared-nginx static sites.
    await this.migrateLegacy()

    // Reclaim revoked share links (and their staging) and expired OAuth tokens.
    for (const id of this.grants.gc()) this.staging.remove(id)
    this.oauth.gc()
    // Remove chat workspaces orphaned by a crash before finally-cleanup ran.
    this.chatController?.sweepWorkspaces()
    // Poll auto-deploy apps' remotes (apps-disabled hosts have no apps to poll)
    if (this.config.appsEnabled !== false) this.autoDeployer.start()
    this.analytics?.start()
    this.hostStats.start()

    const port = this.config.port || 3000

    // The admin page is static text embedded in the binary. Because we serve
    // the exact bytes, we can emit a proper HTTP validator: a content-hash
    // ETag plus `Cache-Control: no-cache` (store, but revalidate before reuse).
    // Caches/browsers revalidate with `If-None-Match`; unchanged assets get a
    // cheap `304 Not Modified`, and a new release changes the hash so the old
    // copy is invalidated automatically — no stale asset, no manual purge, no
    // URL versioning. This is why the same URL can safely be cached.
    const etagFor = (body: string) => `"${createHash("sha1").update(body).digest("base64url")}"`
    const serveUiAsset = (req: Request, body: string, contentType: string, etag: string): Response => {
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Cache-Control": "no-cache",
        ETag: etag,
      }
      if (req.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers })
      }
      return new Response(body, { headers })
    }
    const htmlEtag = etagFor(ADMIN_UI_HTML)

    // Start HTTP server. idleTimeout is raised to Bun's max (255s) so a
    // long-running chat SSE stream isn't cut mid-turn between heartbeats; the
    // per-turn wall-clock cap (<255s) still bounds a turn.
    this.server = Bun.serve({
      port,
      idleTimeout: 255,
      routes: {
        // The admin page carries its styles and scripts inline (assets.ts).
        "/ui": (req) => serveUiAsset(req, ADMIN_UI_HTML, "text/html; charset=utf-8", htmlEtag),
      },
      fetch: (req, srv) => this.handleRequest(req, srv.requestIP(req)?.address ?? ""),
    })
    this.pager?.notify({
      title: "siteio agent started",
      message: `v${getVersion()} on ${this.config.domain}`,
      url: `https://api.${this.config.domain}/ui`,
    })

    // Download the site-preview browser image in the background so the first
    // capture (deploy or manual refresh) doesn't stall on a ~3GB pull — which,
    // behind a CDN request timeout, would otherwise never complete in time.
    this.thumbnails?.prewarm()

    console.log(`> API server listening on port ${port}`)
    console.log(`> Domain: ${this.config.domain}`)
    console.log(`> API URL: https://api.${this.config.domain}`)
    console.log(`> API Key: ${this.config.apiKey}`)
  }

  /**
   * Resolve an app's compose file alone with `docker compose config`: it must
   * parse and contain the primary service. Returns the resolved config and its
   * warnings; throws ValidationError otherwise.
   */
  private async resolveComposeBase(
    app: Pick<App, "name" | "domains" | "compose">
  ): Promise<{ spec: ComposeSpec; warnings: string[] }> {
    const { primaryService, source } = app.compose!
    let spec: ComposeSpec
    try {
      spec = await this.docker.composeConfig(`siteio-${app.name}`, [this.composeBasePath(app)], this.writeComposeEnvFile(app))
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : String(err))
    }
    const missing = missingPrimaryService(spec, primaryService)
    if (missing) throw new ValidationError(missing)
    // Relative bind mounts resolve under the upload folder, which holds only the compose file
    const uploadedRoot = source === "inline" ? this.compose.rootDir() : undefined
    return { spec, warnings: composeWarnings(spec, primaryService, uploadedRoot) }
  }

  /**
   * Check an uploaded compose file when it is stored, so an invalid file or
   * unknown service fails now, not at deploy. Skipped when docker is unavailable.
   */
  private async checkUploadedCompose(app: Pick<App, "name" | "domains" | "compose">): Promise<string[]> {
    if (!this.docker.isAvailable()) return []
    return (await this.resolveComposeBase(app)).warnings
  }

  /**
   * Env file for every docker compose call on an app. It gives compose files
   * `${SITEIO_URL}`, `${SITEIO_DOMAIN}` and `${SITEIO_APP}` for interpolation,
   * followed by the user's own .env: the uploaded one, or for git stacks the
   * repo's .env next to the compose file (--env-file stops compose loading it).
   * Rebuilt on each call so domain changes apply.
   */
  private writeComposeEnvFile(app: Pick<App, "name" | "domains" | "compose">): string {
    const [domain] = this.appStorage.routedDomains(app, this.tenants)
    const userEnv = this.compose.envFileExists(app.name)
      ? this.compose.baseEnvPath(app.name)
      : app.compose?.source === "git"
        ? join(dirname(this.composeBasePath(app)), ".env")
        : undefined
    return this.compose.writeSiteioEnv(
      app.name,
      { SITEIO_APP: app.name, SITEIO_DOMAIN: domain!, SITEIO_URL: `https://${domain}` },
      userEnv
    )
  }


  /**
   * Resolve the [base, override] compose file paths for a compose-based app.
   * For git apps the base lives inside the cloned repo (which must already exist
   * from a prior deploy — lifecycle ops never re-clone).
   */
  private composeFiles(app: App): string[] {
    return [this.composeBasePath(app), this.compose.overridePath(app.name)]
  }

  /** The user's compose file: the uploaded copy, or the file inside the cloned repo. */
  private composeBasePath(app: Pick<App, "name" | "compose">): string {
    if (!app.compose) {
      throw new Error(`composeBasePath called on non-compose app '${app.name}'`)
    }
    return app.compose.source === "inline"
      ? this.compose.baseInlinePath(app.name)
      : join(this.git.repoPath(app.name), app.compose.path)
  }

  stop(): void {
    this.autoDeployer.stop()
    this.analytics?.stop()
    this.hostStats.stop()
    this.traefik?.stop()
    this.thumbnails?.stop()
    if (this.server) {
      this.server.stop()
      this.server = null
    }
  }
}
