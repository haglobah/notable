import { render } from "solid-js/web"
import { App } from "./App.tsx"
import "./styles.css"
import { at } from "./lib/base.ts"

render(() => <App />, document.getElementById("root")!)

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register(at("/sw.js")).catch(e => console.error("service worker registration failed", e))
}
