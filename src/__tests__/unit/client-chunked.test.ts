import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { createHash } from "crypto"
import { SiteioClient } from "../../lib/client.ts"

const realFetch = globalThis.fetch
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 })
const fail = (status: number, error = "nope") => new Response(JSON.stringify({ success: false, error }), { status })

interface Call { url: string; method?: string; body?: Uint8Array; text?: string; headers: Record<string, string> }

describe("Unit: SiteioClient chunked deploy", () => {
  let client: SiteioClient
  let calls: Call[]

  beforeEach(() => {
    client = new SiteioClient({ apiUrl: "http://agent", apiKey: "k" })
    calls = []
  })
  afterEach(() => { globalThis.fetch = realFetch })

  const record = (respond: (c: Call) => Response) => {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const c: Call = {
        url, method: init.method, headers: init.headers as Record<string, string>,
        body: init.body instanceof Uint8Array ? init.body : undefined,
        text: typeof init.body === "string" ? init.body : undefined,
      }
      calls.push(c)
      return respond(c)
    }) as typeof fetch
  }

  const zip = Uint8Array.from({ length: 25 }, (_, i) => i)

  test("a small archive still goes up in one request", async () => {
    record(() => ok({ name: "blog" }))
    await client.deploySite("blog", zip, { partSize: 100 })
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST http://agent/sites/blog"])
  })

  test("a large archive is opened, sent in parts and deployed, reporting progress", async () => {
    record((c) => c.url.endsWith("/uploads") ? ok({ uploadId: "upl_abc", partSize: 10, parts: 3 }) : ok({ name: "blog", version: 2 }))
    const progress: number[] = []
    const info = await client.deploySite("blog", zip, {
      partSize: 10, expectedVersion: 1, onProgress: (sent) => progress.push(sent),
    })
    expect(info.version).toBe(2)
    expect(calls.map((c) => `${c.method} ${c.url.replace("http://agent", "")}`)).toEqual([
      "POST /sites/blog/uploads",
      "PUT /sites/blog/uploads/upl_abc/parts/0",
      "PUT /sites/blog/uploads/upl_abc/parts/1",
      "PUT /sites/blog/uploads/upl_abc/parts/2",
      "POST /sites/blog/uploads/upl_abc/deploy",
    ])
    const opened = JSON.parse(calls[0]!.text!)
    expect(opened).toEqual({ size: 25, partSize: 10, sha256: createHash("sha256").update(zip).digest("hex") })
    expect(calls[3]!.body).toEqual(zip.subarray(20))
    expect(calls[4]!.headers["X-Expected-Version"]).toBe("1")
    expect(progress).toEqual([10, 20, 25])
  })

  test("falls back to a single request when the agent has no upload routes", async () => {
    record((c) => c.url.endsWith("/uploads") ? fail(404, "Not found") : ok({ name: "blog" }))
    await client.deploySite("blog", zip, { partSize: 10 })
    expect(calls.map((c) => `${c.method} ${c.url.replace("http://agent", "")}`)).toEqual([
      "POST /sites/blog/uploads",
      "POST /sites/blog",
    ])
  })

  test("a part is retried after a server error, then the deploy goes on", async () => {
    let failures = 1
    record((c) => {
      if (c.url.endsWith("/uploads")) return ok({ uploadId: "upl_abc", partSize: 10, parts: 3 })
      if (c.url.endsWith("/parts/1") && failures-- > 0) return fail(502, "bad gateway")
      return ok({ name: "blog" })
    })
    await client.deploySite("blog", zip, { partSize: 10 })
    expect(calls.filter((c) => c.url.endsWith("/parts/1"))).toHaveLength(2)
    expect(calls.at(-1)!.url).toEndWith("/deploy")
  })

  test("a refused part aborts the upload and frees it on the agent", async () => {
    record((c) => {
      if (c.url.endsWith("/uploads")) return ok({ uploadId: "upl_abc", partSize: 10, parts: 3 })
      if (c.url.endsWith("/parts/0")) return fail(400, "Part 0 has 9 bytes")
      return ok({ removed: true })
    })
    await expect(client.deploySite("blog", zip, { partSize: 10 })).rejects.toThrow("Part 0")
    expect(calls.at(-1)!.method).toBe("DELETE")
    expect(calls.some((c) => c.url.endsWith("/deploy"))).toBe(false)
  })

  test("a refused upload (over the server limit) is reported, not retried as one request", async () => {
    record(() => fail(413, "Upload too large: 448 MB is over this server's 50 MB limit (SITEIO_MAX_UPLOAD_SIZE)"))
    await expect(client.deploySite("blog", zip, { partSize: 10 })).rejects.toThrow("SITEIO_MAX_UPLOAD_SIZE")
    expect(calls).toHaveLength(1)
  })
})
