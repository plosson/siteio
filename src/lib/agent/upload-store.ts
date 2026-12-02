import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs"
import { join } from "path"
import { createHash, randomBytes } from "crypto"
import { ValidationError } from "../../utils/errors.ts"

// Chunked uploads: a deploy archive too big for one request (a proxy in front
// of the agent may cap request bodies, e.g. Cloudflare at 100 MB) is sent in
// fixed-size parts and reassembled here before the normal deploy runs.
// Layout:
//   <dataDir>/uploads/<id>/meta.json   what was announced (site, size, part size, checksum)
//   <dataDir>/uploads/<id>/part-<n>    one file per received part

export const MAX_UPLOAD_PART_SIZE = 64 * 1024 * 1024 // 64 MB: well under common proxy caps
export const UPLOAD_TTL_MS = 60 * 60 * 1000 // an unfinished upload is dropped after an hour

const ID_RE = /^upl_[a-f0-9]{24}$/
const SHA256_RE = /^[a-f0-9]{64}$/

export interface UploadMeta {
  id: string
  site: string // storage key of the site the archive deploys to
  grant?: string // share-code grant that opened it, when not an operator/tenant key
  size: number // total archive bytes
  partSize: number // bytes per part (the last one may be shorter)
  parts: number // number of parts
  sha256?: string // hex digest of the whole archive, checked on assembly
  createdAt: number // ms since epoch
}

export interface NewUpload {
  site: string
  grant?: string
  size: number
  partSize: number
  sha256?: string
}

export class UploadStore {
  private root: string

  constructor(dataDir: string) {
    this.root = join(dataDir, "uploads")
    if (!existsSync(this.root)) mkdirSync(this.root, { recursive: true, mode: 0o700 })
  }

  // Open an upload. Throws ValidationError on a bad announcement; the caller
  // checks the total against its own size limit first.
  create(input: NewUpload, now = Date.now()): UploadMeta {
    const { size, partSize, sha256 } = input
    if (!Number.isSafeInteger(size) || size <= 0) throw new ValidationError("size must be a positive whole number of bytes")
    if (!Number.isSafeInteger(partSize) || partSize <= 0 || partSize > MAX_UPLOAD_PART_SIZE) {
      throw new ValidationError(`partSize must be between 1 and ${MAX_UPLOAD_PART_SIZE} bytes`)
    }
    if (sha256 !== undefined && !SHA256_RE.test(sha256)) throw new ValidationError("sha256 must be a lowercase hex SHA-256 digest")

    this.sweep(now)
    const meta: UploadMeta = {
      id: `upl_${randomBytes(12).toString("hex")}`,
      site: input.site,
      ...(input.grant ? { grant: input.grant } : {}),
      size,
      partSize,
      parts: Math.ceil(size / partSize),
      ...(sha256 ? { sha256 } : {}),
      createdAt: now,
    }
    mkdirSync(this.dir(meta.id), { recursive: true, mode: 0o700 })
    writeFileSync(join(this.dir(meta.id), "meta.json"), JSON.stringify(meta), { mode: 0o600 })
    return meta
  }

  // The upload with this id, or null if it does not exist (or expired).
  get(id: string, now = Date.now()): UploadMeta | null {
    if (!ID_RE.test(id)) return null
    const metaPath = join(this.dir(id), "meta.json")
    if (!existsSync(metaPath)) return null
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as UploadMeta
    if (now - meta.createdAt > UPLOAD_TTL_MS) {
      this.remove(id)
      return null
    }
    return meta
  }

  // Store part `index`. Its size must match the announcement exactly. Writing
  // the same part again replaces it (a client may retry after a timeout).
  putPart(meta: UploadMeta, index: number, data: Uint8Array): void {
    if (!Number.isSafeInteger(index) || index < 0 || index >= meta.parts) {
      throw new ValidationError(`Part index must be between 0 and ${meta.parts - 1}`)
    }
    const expected = index < meta.parts - 1 ? meta.partSize : meta.size - meta.partSize * (meta.parts - 1)
    if (data.length !== expected) {
      throw new ValidationError(`Part ${index} has ${data.length} bytes, expected ${expected}`)
    }
    const target = join(this.dir(meta.id), `part-${index}`)
    const tmp = `${target}.tmp`
    writeFileSync(tmp, data, { mode: 0o600 })
    renameSync(tmp, target)
  }

  // The reassembled archive. Throws ValidationError when a part is missing or
  // the result does not match the announced size or checksum.
  assemble(meta: UploadMeta): Uint8Array {
    const out = new Uint8Array(meta.size)
    let offset = 0
    for (let i = 0; i < meta.parts; i++) {
      const partPath = join(this.dir(meta.id), `part-${i}`)
      if (!existsSync(partPath)) throw new ValidationError(`Upload is incomplete: part ${i} of ${meta.parts} is missing`)
      const part = readFileSync(partPath)
      if (offset + part.length > meta.size) throw new ValidationError("Upload is larger than announced")
      out.set(part, offset)
      offset += part.length
    }
    if (offset !== meta.size) throw new ValidationError(`Upload has ${offset} bytes, expected ${meta.size}`)
    if (meta.sha256) {
      const digest = createHash("sha256").update(out).digest("hex")
      if (digest !== meta.sha256) throw new ValidationError("Upload checksum does not match: the archive was corrupted in transit")
    }
    return out
  }

  remove(id: string): void {
    if (!ID_RE.test(id)) return
    rmSync(this.dir(id), { recursive: true, force: true })
  }

  // Drop uploads older than the TTL (abandoned by a client that never finished).
  sweep(now = Date.now()): void {
    for (const entry of readdirSync(this.root)) {
      if (!ID_RE.test(entry)) continue
      const metaPath = join(this.dir(entry), "meta.json")
      let createdAt: number
      try {
        createdAt = existsSync(metaPath)
          ? (JSON.parse(readFileSync(metaPath, "utf8")) as UploadMeta).createdAt
          : statSync(this.dir(entry)).mtimeMs
      } catch {
        createdAt = 0
      }
      if (now - createdAt > UPLOAD_TTL_MS) this.remove(entry)
    }
  }

  private dir(id: string): string {
    return join(this.root, id)
  }
}
