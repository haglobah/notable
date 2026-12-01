/*
 * Local only: the PWA behind Flow's preview pane (../.preview.sh), which serves it under $BASE
 * (/_dev/<name>/) from another site than Flow's page. The app asks for everything under its base
 * (app/src/lib/base.ts); here /api and /sync under it go to the preview's server. Its cookies must
 * be third-party cookies to work in the pane's frame (SameSite=None; Secure; Partitioned), and the
 * server checks a cookie request's Origin against its own host, so the proxy sends the server's.
 */
import { mergeConfig, type ProxyOptions } from "vite"
import app from "../app/vite.config.ts"

const prefix = (process.env.BASE ?? "/").replace(/\/$/, "")
const api = process.env.NOTABLE_PREVIEW_API ?? "http://127.0.0.1:3041"

const framed = (cookie: string) =>
  cookie.split(";").filter((part, i) => i === 0 || !/^\s*(samesite|secure|partitioned)\b/i.test(part)).join(";") + "; SameSite=None; Secure; Partitioned"

const toServer = (ws: boolean): ProxyOptions => ({
  target: api,
  ws,
  changeOrigin: true,
  rewrite: url => url.slice(prefix.length),
  configure: proxy => {
    proxy.on("proxyReq", req => { if (req.getHeader("origin")) req.setHeader("origin", api) })
    proxy.on("proxyReqWs", req => { if (req.getHeader("origin")) req.setHeader("origin", api) })
    proxy.on("proxyRes", res => {
      const set = res.headers["set-cookie"]
      if (Array.isArray(set)) res.headers["set-cookie"] = set.map(framed)
    })
  },
})

export default mergeConfig(app, {
  server: {
    proxy: {
      [`${prefix}/api`]: toServer(false),
      [`${prefix}/sync`]: toServer(true),
    },
  },
})
