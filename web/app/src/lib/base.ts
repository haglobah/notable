/*
 * Where the server is, relative to the page: the root in production (Vite's base "/"), a path
 * prefix when the app is served under one (Flow's preview pane: web/preview). Every request to
 * the server goes through `at`, so the session cookie's path and the sync socket follow the base.
 */
/** "" at the root, else the prefix without its trailing slash: the router's base too. */
export const base = (import.meta.env?.BASE_URL ?? "/").replace(/\/$/, "")

/** [path] ("/api/me") under the base. */
export const at = (path: string) => `${base}${path}`
