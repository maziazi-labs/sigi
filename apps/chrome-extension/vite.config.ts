import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

// Ship `manifest.json` inside `dist/` so the build output is directly loadable
// as an unpacked MV3 extension (`chrome://extensions` -> Load unpacked).
const copyManifest = {
  name: "sigi-copy-manifest",
  closeBundle() {
    copyFileSync(`${rootDir}manifest.json`, `${rootDir}dist/manifest.json`);
  },
};

export default defineConfig({
  base: "./",
  plugins: [react(), copyManifest],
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
