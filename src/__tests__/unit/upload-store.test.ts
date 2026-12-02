import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { createHash } from "crypto"
import { MAX_UPLOAD_PART_SIZE, UPLOAD_TTL_MS, UploadStore } from "../../lib/agent/upload-store.ts"

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7) % 256)

describe("Unit: UploadStore", () => {
  let dataDir: string
  let store: UploadStore

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "siteio-uploads-"))
    store = new UploadStore(dataDir)
  })
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

  test("reassembles parts received in any order and checks the checksum", () => {
    const data = bytes(25)
    const meta = store.create({ site: "blog", size: 25, partSize: 10, sha256: sha(data) })
    expect(meta.parts).toBe(3)
    store.putPart(meta, 2, data.subarray(20))
    store.putPart(meta, 0, data.subarray(0, 10))
    store.putPart(meta, 1, data.subarray(10, 20))
    expect(store.assemble(meta)).toEqual(data)
  })

  test("a retried part replaces the previous copy", () => {
    const data = bytes(20)
    const meta = store.create({ site: "blog", size: 20, partSize: 10 })
    store.putPart(meta, 0, new Uint8Array(10))
    store.putPart(meta, 0, data.subarray(0, 10))
    store.putPart(meta, 1, data.subarray(10))
    expect(store.assemble(meta)).toEqual(data)
  })

  test("rejects a part with the wrong size or index", () => {
    const meta = store.create({ site: "blog", size: 25, partSize: 10 })
    expect(() => store.putPart(meta, 0, bytes(9))).toThrow("expected 10")
    expect(() => store.putPart(meta, 2, bytes(10))).toThrow("expected 5")
    expect(() => store.putPart(meta, 3, bytes(5))).toThrow("between 0 and 2")
    expect(() => store.putPart(meta, -1, bytes(10))).toThrow("between 0 and 2")
  })

  test("refuses to assemble an incomplete upload", () => {
    const meta = store.create({ site: "blog", size: 20, partSize: 10 })
    store.putPart(meta, 0, bytes(10))
    expect(() => store.assemble(meta)).toThrow("part 1 of 2 is missing")
  })

  test("detects corruption through the checksum", () => {
    const data = bytes(20)
    const meta = store.create({ site: "blog", size: 20, partSize: 10, sha256: sha(data) })
    store.putPart(meta, 0, data.subarray(0, 10))
    store.putPart(meta, 1, new Uint8Array(10))
    expect(() => store.assemble(meta)).toThrow("checksum does not match")
  })

  test("validates the announcement", () => {
    expect(() => store.create({ site: "blog", size: 0, partSize: 10 })).toThrow("size")
    expect(() => store.create({ site: "blog", size: 1.5, partSize: 10 })).toThrow("size")
    expect(() => store.create({ site: "blog", size: 10, partSize: 0 })).toThrow("partSize")
    expect(() => store.create({ site: "blog", size: 10, partSize: MAX_UPLOAD_PART_SIZE + 1 })).toThrow("partSize")
    expect(() => store.create({ site: "blog", size: 10, partSize: 5, sha256: "nope" })).toThrow("sha256")
  })

  test("unknown or malformed ids are not found, and never escape the uploads folder", () => {
    expect(store.get("upl_000000000000000000000000")).toBeNull()
    expect(store.get("../../etc")).toBeNull()
    store.remove("../../etc") // must be a no-op
    expect(existsSync(dataDir)).toBe(true)
  })

  test("an expired upload is gone, and a new upload sweeps abandoned ones", () => {
    const t0 = 1_000_000
    const old = store.create({ site: "blog", size: 10, partSize: 10 }, t0)
    expect(store.get(old.id, t0 + UPLOAD_TTL_MS + 1)).toBeNull()

    const abandoned = store.create({ site: "blog", size: 10, partSize: 10 }, t0)
    store.create({ site: "blog", size: 10, partSize: 10 }, t0 + UPLOAD_TTL_MS + 1)
    expect(readdirSync(join(dataDir, "uploads"))).not.toContain(abandoned.id)
  })
})
