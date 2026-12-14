import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostPermissions, resolveApiOrigin } from "./src/lib/origin.js";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

/**
 * Ships `manifest.json` inside the build output so it is directly loadable as
 * an unpacked MV3 extension (`chrome://extensions` -> Load unpacked).
 *
 * `host_permissions` is generated from the same origin the bundle calls, so a
 * build against another Core API (e.g. `VITE_SIGI_CORE_API_URL`) keeps the
 * extension's fetch permissions in sync. Chrome blocks a request whose origin
 * is not covered by a host permission, so a stale manifest would break the
 * extension at runtime.
 */
export function writeManifestPlugin(apiOrigin: string): Plugin {
  let outDir = join(rootDir, "dist");

  return {
    name: "sigi-write-manifest",
    configResolved(config) {
      outDir = isAbsolute(config.build.outDir)
        ? config.build.outDir
        : join(rootDir, config.build.outDir);
    },
    closeBundle() {
      const manifest = JSON.parse(
        readFileSync(`${rootDir}manifest.json`, "utf8")
      ) as { host_permissions?: string[] };

      manifest.host_permissions = buildHostPermissions(
        manifest.host_permissions ?? [],
        apiOrigin
      );

      writeFileSync(
        join(outDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 2)}\n`
      );
    },
  };
}

export default defineConfig(({ mode }) => {
  // `loadEnv` merges the `.env` files for this mode with the `VITE_`-prefixed
  // shell variables. The runtime constant resolves the same values through
  // `import.meta.env`, so both sides agree on the origin no matter whether it
  // came from a `.env` file or from the shell.
  const env = loadEnv(mode, rootDir, "VITE_");

  return {
    base: "./",
    plugins: [react(), writeManifestPlugin(resolveApiOrigin(env))],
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
  };
});
