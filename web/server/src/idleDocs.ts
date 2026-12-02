/*
 * Docs nobody syncs leave memory. automerge-repo keeps every doc a peer has synced loaded until
 * the process ends, and a loaded doc costs about 50 times its size on disk (Automerge builds a JS
 * object per map and list; a PDF notebook has one page map per document page). The tablet syncs
 * every notebook, so the whole library stayed in memory: 368 notebooks, 13 MB on disk, 800 MB of
 * RSS (2026-12-02).
 *
 * A doc idle for `idleMs` (no sync, request or ephemeral message either way) is flushed and
 * dropped from the repo. The next message for it loads it from storage again, as after a restart:
 * the peers' sync states for it start over, which the sync protocol handles (syncAdapter.ts
 * announces docs a peer synced before, so the server resumes pushing to it). This needs
 * web/scripts/patch-deps.mjs, without which automerge-repo keeps every loaded doc reachable.
 */
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import type { DocumentId, Repo } from "@automerge/automerge-repo"

let gc: ((options: object) => void) | undefined

/**
 * A full collection that hands the freed pages back to the system at once. After a plain one, V8
 * keeps them for reuse: the unloaded library left the heap at 21 MB and RSS at 700 MB for good;
 * with this, RSS went down to 240 MB (boot: 134 MB). Takes 50 to 200 ms; runs only after a sweep
 * that unloaded something.
 */
export function releaseMemory() {
  if (!gc) {
    setFlagsFromString("--expose-gc")
    gc = runInNewContext("gc") as (options: object) => void
  }
  gc({ type: "major", execution: "sync", flavor: "last-resort" })
}

export class IdleDocs {
  readonly idleMs: number
  #lastUsed = new Map<DocumentId, number>()
  #unloaded = 0
  #sweeping = false
  #now: () => number

  constructor(idleMs: number, now: () => number = Date.now) {
    this.idleMs = idleMs
    this.#now = now
  }

  /** A message for the doc went in or out. */
  touch(documentId: DocumentId) {
    this.#lastUsed.set(documentId, this.#now())
  }

  /** Docs dropped from memory since the start. */
  get unloaded() { return this.#unloaded }

  /**
   * Unloads the ready docs idle for `idleMs`, except the pinned ones. A doc first seen here (made
   * by the server itself, or loaded without a message) counts as used now.
   */
  async sweep(repo: Repo, pinned: (documentId: DocumentId) => boolean): Promise<number> {
    if (this.#sweeping) return 0
    this.#sweeping = true
    let n = 0
    try {
      const now = this.#now()
      for (const [id, handle] of Object.entries(repo.handles) as [DocumentId, (typeof repo.handles)[DocumentId]][]) {
        const last = this.#lastUsed.get(id)
        if (last === undefined) { this.#lastUsed.set(id, now); continue }
        if (now - last < this.idleMs || !handle.isReady() || pinned(id)) continue
        await repo.flush([id])
        // A message during the flush keeps it.
        if (this.#lastUsed.get(id) !== last || repo.handles[id] !== handle) continue
        await repo.removeFromCache(id)
        this.#lastUsed.delete(id)
        n++
      }
      // Docs gone from the repo some other way (deleted).
      for (const id of this.#lastUsed.keys()) if (!repo.handles[id]) this.#lastUsed.delete(id)
    } finally {
      this.#sweeping = false
    }
    this.#unloaded += n
    return n
  }
}
