import { defineConfig } from "vite";

export default defineConfig({
  // GitHub Pages serves this app from a subpath:
  // https://ronaldo199054-coder.github.io/private-agent-pay/
  base: "/private-agent-pay/",
  // Required by @anomaorg/arm-bindings: it locates its WASM binary relative to
  // import.meta.url, so Vite must not pre-bundle it (see SDK README).
  optimizeDeps: { exclude: ["@anomaorg/arm-bindings"] },
  server: { port: 5173 },
});
