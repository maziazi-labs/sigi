import { DEFAULT_CORE_API_ORIGIN } from "@sigi/shared-types";

/** The Core API origin the extension talks to when nothing overrides it. */
export const DEFAULT_API_ORIGIN = DEFAULT_CORE_API_ORIGIN;

/**
 * Resolves the Core API origin from build-time environment values.
 *
 * The runtime constant and the generated `manifest.json` must agree on the
 * origin: Chrome blocks a request whose origin is not covered by a host
 * permission, so a bundle built against one origin and a manifest built
 * against another fail at runtime.
 *
 * Both sides read the same `VITE_`-prefixed values, including the ones that
 * come from a `.env` file rather than from the shell environment.
 */
export function resolveApiOrigin(
  env: Record<string, string | undefined>
): string {
  const raw = env.VITE_SIGI_CORE_API_URL?.trim();
  if (!raw) return DEFAULT_API_ORIGIN;
  return raw.replace(/\/+$/, "");
}

/**
 * Builds the `host_permissions` list for the shipped manifest.
 *
 * The checked-in permissions keep the local Core API, and the resolved
 * origin is added so a build against another Core API keeps the extension's
 * fetch permissions in sync.
 */
export function buildHostPermissions(
  basePermissions: string[],
  origin: string
): string[] {
  const permissions = new Set(basePermissions);
  permissions.add(`${origin.replace(/\/+$/, "")}/*`);
  permissions.add("http://localhost:8787/*");
  return [...permissions];
}
