/* The small HTTP helpers every route uses: errors that become a JSON answer, JSON in and out. */
import type { IncomingMessage, ServerResponse } from "node:http"

export const MAX_JSON_BYTES = 16 * 1024

/** Thrown by a route; the server answers `status` with `{error: message}`. */
export class HttpError extends Error {
  status: number
  headers: Record<string, string>
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message)
    this.status = status
    this.headers = headers
  }
}

export const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  const data = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data), "cache-control": "no-store", ...headers })
  res.end(data)
}

export const readBody = async (req: IncomingMessage): Promise<string> => {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_JSON_BYTES) throw new HttpError(413, "request too large")
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  const body = await readBody(req)
  try {
    const v = JSON.parse(body)
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error()
    return v
  } catch {
    throw new HttpError(400, "invalid JSON body")
  }
}
