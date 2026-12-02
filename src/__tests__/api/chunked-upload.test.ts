import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtempSync, readdirSync, rmSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { createHash, randomBytes } from "crypto"
import { zipSync, unzipSync } from "fflate"
import { AgentServer } from "../../lib/agent/server.ts"
import { FakeRuntime } from "../helpers/fake-runtime.ts"
import type { AgentConfig, ApiResponse, ShareGrantCreated, SiteInfo, Tenant } from "../../types.ts"

const TENANT: Tenant = { domain: "friend.com", apiKey: "key-a", createdAt: "2026-10-08T00:00:00.000Z" }

function makeServer(dataDir: string, runtime: FakeRuntime, maxUploadSize = 50 * 1024 * 1024): AgentServer {
  const config: AgentConfig = {
    apiKey: "god-key", dataDir, domain: "example.com",
    maxUploadSize, httpPort: 8080, httpsPort: 8443, skipTraefik: true,
    tenants: [TENANT],
  }
  return new AgentServer(config, runtime)
}

const GOD = { "X-API-Key": "god-key" }
const json = (key: string) => ({ "X-API-Key": key, "Content-Type": "application/json" })
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

// A site archive with an incompressible payload, so it really spans several parts.
const archive = (html: string) =>
  zipSync({ "public/index.html": new TextEncoder().encode(html), "public/blob.bin": randomBytes(6000) })

describe("API: chunked site upload", () => {
  let dataDir: string
  let runtime: FakeRuntime
  let server: AgentServer

  const req = (path: string, init: RequestInit = {}, host = "localhost") =>
    server.handleRequestForTest(new Request(`http://x${path}`, init), host)

  // The whole client-side protocol: open, send every part, deploy.
  async function chunkedDeploy(
    prefix: string, name: string, zip: Uint8Array, key: string,
    opts: { partSize?: number; host?: string; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const partSize = opts.partSize ?? 1024
    const open = await req(`${prefix}/sites/${name}/uploads`, {
      method: "POST", headers: json(key), body: JSON.stringify({ size: zip.length, partSize, sha256: sha(zip) }),
    }, opts.host)
    if (open.status !== 200) return open
    const { uploadId, parts } = ((await open.json()) as ApiResponse<{ uploadId: string; parts: number }>).data!
    for (let i = parts - 1; i >= 0; i--) { // out of order on purpose
      const put = await req(`${prefix}/sites/${name}/uploads/${uploadId}/parts/${i}`, {
        method: "PUT", headers: { "X-API-Key": key }, body: zip.subarray(i * partSize, (i + 1) * partSize),
      }, opts.host)
      expect(put.status).toBe(200)
    }
    return req(`${prefix}/sites/${name}/uploads/${uploadId}/deploy`, {
      method: "POST", headers: { "X-API-Key": key, ...opts.headers },
    }, opts.host)
  }

  const liveIndex = async (name: string, host = "localhost", key = "god-key") => {
    const res = await req(`/sites/${name}/download`, { headers: { "X-API-Key": key } }, host)
    return new TextDecoder().decode(unzipSync(new Uint8Array(await res.arrayBuffer()))["public/index.html"]!)
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "siteio-chunked-"))
    runtime = new FakeRuntime()
    server = makeServer(dataDir, runtime)
  })
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

  test("an archive sent in parts deploys like a single upload, and the parts are cleaned up", async () => {
    const zip = archive("<h1>chunked</h1>")
    expect(zip.length).toBeGreaterThan(3 * 1024)
    const res = await chunkedDeploy("", "blog", zip, "god-key")
    expect(res.status).toBe(200)
    const info = ((await res.json()) as ApiResponse<SiteInfo>).data!
    expect(info.status).toBe("running")
    expect(info.version).toBe(1)
    expect(await liveIndex("blog")).toBe("<h1>chunked</h1>")
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([])
  })

  test("the deploy step honours X-Expected-Version", async () => {
    expect((await chunkedDeploy("", "blog", archive("<h1>v1</h1>"), "god-key")).status).toBe(200)
    expect((await chunkedDeploy("", "blog", archive("<h1>v2</h1>"), "god-key")).status).toBe(200)
    const stale = await chunkedDeploy("", "blog", archive("<h1>stale</h1>"), "god-key", { headers: { "X-Expected-Version": "1" } })
    expect(stale.status).toBe(409)
    expect(await liveIndex("blog")).toBe("<h1>v2</h1>")
  })

  test("a total over the server limit is refused before any part is sent", async () => {
    server = makeServer(dataDir, runtime, 4096)
    const res = await req("/sites/blog/uploads", {
      method: "POST", headers: json("god-key"), body: JSON.stringify({ size: 10_000, partSize: 1024 }),
    })
    expect(res.status).toBe(413)
    expect(((await res.json()) as ApiResponse<unknown>).error).toContain("SITEIO_MAX_UPLOAD_SIZE")
  })

  test("deploying an incomplete upload fails without touching the site", async () => {
    const zip = archive("<h1>partial</h1>")
    const open = await req("/sites/blog/uploads", {
      method: "POST", headers: json("god-key"), body: JSON.stringify({ size: zip.length, partSize: 1024 }),
    })
    const { uploadId } = ((await open.json()) as ApiResponse<{ uploadId: string }>).data!
    await req(`/sites/blog/uploads/${uploadId}/parts/0`, { method: "PUT", headers: GOD, body: zip.subarray(0, 1024) })
    const res = await req(`/sites/blog/uploads/${uploadId}/deploy`, { method: "POST", headers: GOD })
    expect(res.status).toBe(400)
    expect(((await res.json()) as ApiResponse<unknown>).error).toContain("missing")
    const site = await req("/sites/blog", { headers: GOD })
    expect(site.status).toBe(404)
  })

  test("an upload is bound to its site", async () => {
    const zip = archive("<h1>x</h1>")
    const open = await req("/sites/blog/uploads", {
      method: "POST", headers: json("god-key"), body: JSON.stringify({ size: zip.length, partSize: 1024 }),
    })
    const { uploadId } = ((await open.json()) as ApiResponse<{ uploadId: string }>).data!
    const other = await req(`/sites/other/uploads/${uploadId}/parts/0`, { method: "PUT", headers: GOD, body: zip.subarray(0, 1024) })
    expect(other.status).toBe(404)
  })

  test("an abandoned upload can be deleted", async () => {
    const open = await req("/sites/blog/uploads", {
      method: "POST", headers: json("god-key"), body: JSON.stringify({ size: 2048, partSize: 1024 }),
    })
    const { uploadId } = ((await open.json()) as ApiResponse<{ uploadId: string }>).data!
    const del = await req(`/sites/blog/uploads/${uploadId}`, { method: "DELETE", headers: GOD })
    expect(del.status).toBe(200)
    expect(readdirSync(join(dataDir, "uploads"))).toEqual([])
  })

  test("a tenant key can deploy its own site in parts", async () => {
    const res = await chunkedDeploy("", "blog", archive("<h1>tenant</h1>"), "key-a", { host: "api.friend.com" })
    expect(res.status).toBe(200)
    expect(((await res.json()) as ApiResponse<SiteInfo>).data!.url).toBe("https://blog.friend.com")
    expect(await liveIndex("blog", "api.friend.com", "key-a")).toBe("<h1>tenant</h1>")
  })

  test("a share code deploys its own site in parts through /_siteio, and only its own", async () => {
    await req("/sites/blog", {
      method: "POST", headers: { ...GOD, "Content-Type": "application/zip" },
      body: zipSync({ "public/index.html": new TextEncoder().encode("<h1>original</h1>") }),
    })
    const grant = await req("/sites/blog/grants", { method: "POST", headers: json("god-key"), body: "{}" })
    const code = ((await grant.json()) as ApiResponse<ShareGrantCreated>).data!.code

    const res = await chunkedDeploy("/_siteio", "blog", archive("<h1>invitee</h1>"), code, { host: "blog.example.com" })
    expect(res.status).toBe(200)
    expect(await liveIndex("blog")).toBe("<h1>invitee</h1>")

    const elsewhere = await req("/_siteio/sites/other/uploads", {
      method: "POST", headers: json(code), body: JSON.stringify({ size: 2048, partSize: 1024 }),
    }, "blog.example.com")
    expect(elsewhere.status).toBe(403)
  })
})
