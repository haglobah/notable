/*
 * Prometheus metrics for the dashboards in noldor (modules/metrics/dashboards.nix), in the text
 * format, without a client library. Listens on 127.0.0.1 only; Caddy proxies only the main port.
 * Names follow prom-client's process and Node defaults where they overlap, as the humane tools
 * apps' do, so one panel can show them all.
 */
import { createServer, type Server } from "node:http"

export type Gauges = {
  sockets: () => number
  docsLoaded: () => number
  docsUnloaded: () => number
}

const started = Date.now() / 1000

export function metricsText(g: Gauges): string {
  const m = process.memoryUsage()
  const series: [name: string, type: "gauge" | "counter", help: string, value: number][] = [
    ["process_resident_memory_bytes", "gauge", "Resident memory size in bytes.", m.rss],
    ["process_start_time_seconds", "gauge", "Start time of the process since unix epoch in seconds.", started],
    ["nodejs_heap_size_total_bytes", "gauge", "Process heap size from Node.js in bytes.", m.heapTotal],
    ["nodejs_heap_size_used_bytes", "gauge", "Process heap size used from Node.js in bytes.", m.heapUsed],
    ["nodejs_external_memory_bytes", "gauge", "Node.js external memory size in bytes (WASM included).", m.external],
    ["notable_sync_sockets", "gauge", "Open sync WebSockets.", g.sockets()],
    ["notable_docs_loaded", "gauge", "Automerge docs held in memory.", g.docsLoaded()],
    ["notable_docs_unloaded_total", "counter", "Docs dropped from memory after sitting idle.", g.docsUnloaded()],
  ]
  return series.map(([name, type, help, value]) => `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${name} ${value}\n`).join("")
}

/** Serves GET /metrics on 127.0.0.1:port. A port that can't bind is logged; the server goes on without metrics. */
export function serveMetrics(port: number, g: Gauges, log: (msg: string) => void): Server {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/metrics") {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" })
    res.end(metricsText(g))
  })
  server.on("error", e => log(`[metrics] listener failed: ${e.message}`))
  server.listen(port, "127.0.0.1")
  return server
}
