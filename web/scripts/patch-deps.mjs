/*
 * Fixes in installed dependencies, applied after every install: by `postinstall` here and by the
 * Nix package (nix/package.nix), whose `npm ci` runs no scripts. Each fix finds its exact line and
 * fails the install when the line is gone, so an upgrade makes us look again instead of shipping
 * without it. Running it twice is harmless.
 *
 * automerge-repo 2.5.6, Repo.js: every load races the doc against the module-wide
 * `foreverPromise`, which never settles. Each race leaves a reaction on it that keeps the race's
 * result, the whole doc as loaded, reachable for the life of the process, so a doc the server
 * unloads (`repo.removeFromCache`) frees nothing. A promise per load goes with its load.
 *
 * automerge-repo 2.5.6, Repo.removeFromCache: unloading swaps the handle's doc for an empty one,
 * which fires "heads-changed" and "change". The repo's save listener then writes that empty doc
 * over the stored one (a compacting save replaces every chunk: the doc is gone from disk), and
 * whatever still holds the handle (a synchronizer's sync with a peer that just joined) waits for
 * it to be ready again: two minutes, then an unhandled rejection that ends the process. The handle
 * is dropped from the repo anyway, so it is not unloaded: it loses its listeners (it must never
 * save again; the next find makes a new handle) and keeps its doc until nothing holds it.
 *
 * automerge-repo 2.5.6, DocSynchronizer.beginSync: when a peer has said it has the doc, a new peer's
 * sync first waits for the doc to be ready, and nothing catches that wait failing (`void
 * beginSync(…)`). A device that starts sending a new doc and drops off before all of it arrived
 * leaves the server claiming a doc it can't make ready: the next device to ask for it ended the
 * process 60 s later (found 2026-12-02, reproduced with two clients). The sync goes on as for a
 * doc the server doesn't have.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** web/node_modules: npm hoists every workspace's dependencies there. */
const modules = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules")

const fixes = [
  {
    pkg: "@automerge/automerge-repo",
    version: "2.5.6",
    file: "dist/Repo.js",
    from: "signal ? abortable(foreverPromise, signal) : foreverPromise);",
    to: "signal ? abortable(new Promise(() => { }), signal) : new Promise(() => { })); // patched by web/scripts/patch-deps.mjs",
  },
  {
    pkg: "@automerge/automerge-repo",
    version: "2.5.6",
    file: "dist/Repo.js",
    from: `            if (handle.isReady()) {
                handle.unload();`,
    to: `            if (handle.isReady()) {
                handle.removeAllListeners(); // patched by web/scripts/patch-deps.mjs: no unload`,
  },
  {
    pkg: "@automerge/automerge-repo",
    version: "2.5.6",
    file: "dist/synchronizer/DocSynchronizer.js",
    from: `        if (peersWithDocument) {
            await this.#handle.whenReady();
        }`,
    to: `        if (peersWithDocument) {
            await this.#handle.whenReady().catch(() => { }); // patched by web/scripts/patch-deps.mjs
        }`,
  },
]

for (const f of fixes) {
  const root = join(modules, f.pkg)
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  if (version !== f.version) throw new Error(`patch-deps: ${f.pkg} is ${version}, the fix is for ${f.version}; check whether it is still needed`)
  const path = join(root, f.file)
  const src = readFileSync(path, "utf8")
  if (src.includes(f.to)) continue
  if (src.split(f.from).length !== 2) throw new Error(`patch-deps: ${f.pkg}/${f.file} no longer has the line to fix`)
  writeFileSync(path, src.replace(f.from, f.to))
  console.log(`patch-deps: fixed ${f.pkg}/${f.file}`)
}
