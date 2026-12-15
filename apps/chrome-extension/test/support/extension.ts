import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The `apps/chrome-extension` package root. */
export const EXTENSION_ROOT = dirname(
  dirname(dirname(fileURLToPath(import.meta.url)))
);
/** The repository root, one level above the workspace packages. */
export const REPO_ROOT = dirname(dirname(EXTENSION_ROOT));
/** The MV3 bundle Playwright loads. */
export const DIST_DIR = join(EXTENSION_ROOT, "dist");

/** Builds the shared types the extension bundle and the Core API need. */
export function buildSharedTypes(): void {
  execFileSync("pnpm", ["--filter", "@sigi/shared-types", "build"], {
    cwd: EXTENSION_ROOT,
    stdio: "pipe",
  });
}

/**
 * Builds the MV3 bundle so the tests load the same artifact that ships.
 *
 * The extra environment values are passed to `vite build`, so a build against
 * another Core API (the live mode points `VITE_SIGI_CORE_API_URL` at a local
 * Core API) ends up in the bundle *and* in the generated `host_permissions`.
 */
export function buildExtensionBundle(
  env: Record<string, string> = {}
): void {
  execFileSync("pnpm", ["--filter", "@sigi/chrome-extension", "build"], {
    cwd: EXTENSION_ROOT,
    stdio: "pipe",
    env: { ...process.env, ...env },
  });
}

/** Builds the shared types and the MV3 bundle, in that order. */
export function buildExtension(env: Record<string, string> = {}): void {
  buildSharedTypes();
  buildExtensionBundle(env);
}
