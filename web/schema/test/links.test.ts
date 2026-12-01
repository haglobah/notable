/*
 * Entries sent from Links (Readings): sourceUrl, linksWorkId, ratedAt. Optional and additive; the
 * Kotlin app doesn't know them, and its edits must keep them (LinksFieldsTest.kt writes
 * library-links-edited-from-kotlin.automerge, read here).
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import * as A from "@automerge/automerge"
import { libraryFromJson, libraryToJson, libraryValue, readLibrary, setRating, SchemaError, type Library } from "../src/index.ts"

const fixture = (name: string) => new URL(`../fixtures/${name}`, import.meta.url)
const links: Library = libraryFromJson(JSON.parse(readFileSync(fixture("library-links-v1.json"), "utf8")))

type D = Record<string, any>
const doc = () => A.from(libraryValue(links) as D)

test("the Links fields survive save/load and the JSON round trip", () => {
  assert.deepEqual(readLibrary(A.load(A.save(doc()))), links)
  assert.deepEqual(libraryFromJson(libraryToJson(links)), links)
  const e = links.notebooks["l-article"]
  assert.equal(e.sourceUrl, "https://example.org/essays/synthesis?ref=links#top")
  assert.equal(e.linksWorkId, "8f1c2a3e-6b7d-4e5f-9a0b-1c2d3e4f5a6b")
  assert.deepEqual(e.ratedAt, new Date("2026-12-01T07:59:00.123Z"))
})

test("golden links library written by TS reads back exactly", () => {
  assert.deepEqual(readLibrary(A.load(readFileSync(fixture("library-links-v1.automerge")))), links)
})

test("entries without them read without them", () => {
  const e = readLibrary(doc()).notebooks["b-unstamped"]
  assert.ok(!("sourceUrl" in e) && !("linksWorkId" in e) && !("ratedAt" in e))
  assert.equal(e.rating, 5)
})

test("they are strict: scalar strings and a timestamp", () => {
  const bad = (f: (x: D) => void, msg: RegExp) => assert.throws(() => readLibrary(A.change(doc(), f)), (e: Error) => e instanceof SchemaError && msg.test(e.message))
  bad(x => { x.notebooks["l-article"].sourceUrl = "text" }, /notebooks\.l-article\.sourceUrl: expected a scalar string, got collaborative Text/)
  bad(x => { x.notebooks["l-article"].linksWorkId = 7 }, /notebooks\.l-article\.linksWorkId: expected a scalar string/)
  bad(x => { x.notebooks["l-article"].ratedAt = 1764575940123 }, /notebooks\.l-article\.ratedAt: expected a timestamp/)
})

test("setRating stamps ratedAt", () => {
  const at = new Date("2026-12-02T10:00:00.000Z")
  const e = readLibrary(A.change(doc(), x => setRating(x, "b-unstamped", 9, at))).notebooks["b-unstamped"]
  assert.equal(e.rating, 9)
  assert.deepEqual(e.ratedAt, at)
  const cleared = readLibrary(A.change(doc(), x => setRating(x, "l-article", null, at))).notebooks["l-article"]
  assert.equal(cleared.rating, null)
  assert.deepEqual(cleared.ratedAt, at)
})

test("Kotlin's edits keep the Links fields", t => {
  const name = "library-links-edited-from-kotlin.automerge"
  if (!existsSync(fixture(name))) return t.skip(`missing ${name}; run the Kotlin LinksFieldsTest with UPDATE_FIXTURES=1`)
  const edited = readLibrary(A.load(readFileSync(fixture(name))))
  for (const id of ["l-article", "l-paper"]) {
    const before = links.notebooks[id], after = edited.notebooks[id]
    assert.equal(after.sourceUrl, before.sourceUrl, `${id}.sourceUrl`)
    assert.equal(after.linksWorkId, before.linksWorkId, `${id}.linksWorkId`)
    assert.deepEqual(after.ratedAt, before.ratedAt, `${id}.ratedAt`)
  }
  // The edits themselves are there (LinksFieldsTest.kt makes them).
  assert.notDeepEqual(edited.notebooks["l-article"], links.notebooks["l-article"])
})
