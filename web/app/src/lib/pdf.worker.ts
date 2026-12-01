/// <reference lib="webworker" />
/* The PWA's MuPDF worker (@notable/reader): blobs from /api/blobs, through the service worker's cache. */
import { servePdfWorker } from "@notable/reader/worker"
import { at } from "./base.ts"

servePdfWorker(self as unknown as DedicatedWorkerGlobalScope, hash => at(`/api/blobs/${hash}`))
