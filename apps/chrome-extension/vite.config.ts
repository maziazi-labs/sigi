import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

/**
 * Ships `manifest.json` inside `dist/` so the build output is directly loadable
 * as an unpacked MV3 extension (`chrome://extensions` -> Load unpacked).
 *
 * `host_permissions` is generated from the same origin the bundle calls, so a
 * build against another Core API (e.g. `VITE_SIGI_CORE_API_URL`) keeps the
 * extension's fetch permissions in sync. Chrome blocks a request whose origin
 * is not covered by a host permission, so a stale manifest would break the
 * extension at runtime.
 */
const writeManifest = {
  name: "sigi-write-manifest",
  closeBundle() {
    const manifest = JSON.parse(
      readFileSync(`${rootDir}manifest.json`, "utf8")
    ) as { host_permissions?: string[] };

    const apiOrigin = process.env.VITE_SIGI_CORE_API_URL ?? "https://api.sigi.app";
    const permissions = new Set(manifest.host_permissions ?? []);
    permissions.add(`${apiOrigin.replace(/\/+$/, "")}/*`);
    permissions.add("http://localhost:8787/*");

    manifest.host_permissions = [...permissions];
    writeFileSync(
      `${rootDir}dist/manifest.json`,
      `${JSON.stringify(manifest, null, 2)}\n`
    );
  },
};

export default defineConfig({
  base: "./",
  plugins: [react(), writeManifest],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        sidepanel: `${rootDir}sidepanel.html`,
        background: `${rootDir}src/background.ts`,
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
      },
    },
  },
});
