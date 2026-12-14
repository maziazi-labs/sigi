import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AutoguardGroupStateSchema,
  AutoguardScanQuotaSchema,
} from "@sigi/shared-types";

import { SqliteStore } from "../src/db/sqlite.js";
import { Orchestrator, loadAdapterConfigs } from "../src/orchestrator.js";
import { createApp, type Runtime } from "../src/server.js";
import { loadAuthConfig } from "../src/security/auth.js";
import { CircuitBreakerRegistry } from "../src/security/circuitBreaker.js";

/**
 * Auto-Guard persistence over HTTP (issue #17): the Telegram Bot toggles the
 * per-group opt-in flag and consumes the 15 escalated scans/group/day
 * budget through these routes.
 */

const INTERNAL_API_KEY = "internal-bot-key";
const PUBLIC_API_KEY = "public-demo-key";
const CHAT_ID = "-1001234567890";
const ADMIN_ID = "111";

function buildRuntime(store: SqliteStore): Runtime {
  const env = {
    INTERNAL_BOT_API_KEY: INTERNAL_API_KEY,
    PUBLIC_DEMO_API_KEY: PUBLIC_API_KEY,
  };
  const breakers = new CircuitBreakerRegistry();
  return {
    store,
    orchestrator: new Orchestrator({
      store,
      adapters: loadAdapterConfigs(env),
      breakers,
    }),
    authConfig: loadAuthConfig(env),
    breakers,
    startedAt: Date.now(),
  };
}

describe("Auto-Guard routes (issue #17)", () => {
  let dir: string;
  let store: SqliteStore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sigi-autoguard-"));
    store = new SqliteStore({ path: join(dir, "sigi.db"), pruneIntervalMs: 60_000 });
    app = createApp(() => buildRuntime(store));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const internalHeaders = {
    "x-api-key": INTERNAL_API_KEY,
    "x-caller-id": `tg:${ADMIN_ID}`,
  };

  it("refuses a request without the internal bot key", async () => {
    const response = await app.request(`/v1/autoguard/groups/${CHAT_ID}`);

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("refuses the public demo tier", async () => {
    const response = await app.request(`/v1/autoguard/groups/${CHAT_ID}`, {
      headers: { "x-api-key": PUBLIC_API_KEY },
    });

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("reports a group that never opted in as disabled", async () => {
    const response = await app.request(`/v1/autoguard/groups/${CHAT_ID}`, {
      headers: internalHeaders,
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(AutoguardGroupStateSchema.safeParse(body).success).toBe(true);
    expect(body.enabled).toBe(false);
    expect(body.chat_id).toBe(CHAT_ID);
  });

  it("stores the opt-in flag of a group", async () => {
    const response = await app.request(`/v1/autoguard/groups/${CHAT_ID}`, {
      method: "PUT",
      headers: { ...internalHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, enabled_by_user_id: ADMIN_ID }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.enabled).toBe(true);
    expect(body.enabled_by_user_id).toBe(ADMIN_ID);

    const stored = store.getAutoguardGroup(CHAT_ID);
    expect(stored?.enabled).toBe(true);
  });

  it("turns Auto-Guard off again", async () => {
    await app.request(`/v1/autoguard/groups/${CHAT_ID}`, {
      method: "PUT",
      headers: { ...internalHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, enabled_by_user_id: ADMIN_ID }),
    });

    const response = await app.request(`/v1/autoguard/groups/${CHAT_ID}`, {
      method: "PUT",
      headers: { ...internalHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false, enabled_by_user_id: ADMIN_ID }),
    });

    expect(response.status).toBe(200);
    expect((await response.json()).enabled).toBe(false);
  });

  it("rejects a malformed chat id", async () => {
    const response = await app.request("/v1/autoguard/groups/not-a-chat", {
      headers: internalHeaders,
    });

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("INVALID_PAYLOAD");
  });

  it("rejects a toggle without the admin id", async () => {
    const response = await app.request(`/v1/autoguard/groups/${CHAT_ID}`, {
      method: "PUT",
      headers: { ...internalHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("INVALID_PAYLOAD");
  });

  it("caps escalated scans at 15 per group per day", async () => {
    await app.request(`/v1/autoguard/groups/${CHAT_ID}`, {
      method: "PUT",
      headers: { ...internalHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, enabled_by_user_id: ADMIN_ID }),
    });

    for (let index = 0; index < 15; index += 1) {
      const response = await app.request(
        `/v1/autoguard/groups/${CHAT_ID}/scans`,
        { method: "POST", headers: internalHeaders }
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(AutoguardScanQuotaSchema.safeParse(body).success).toBe(true);
      expect(body.allowed).toBe(true);
      expect(body.remaining).toBe(14 - index);
    }

    const blocked = await app.request(`/v1/autoguard/groups/${CHAT_ID}/scans`, {
      method: "POST",
      headers: internalHeaders,
    });

    expect(blocked.status).toBe(200);
    const blockedBody = await blocked.json();
    expect(blockedBody.allowed).toBe(false);
    expect(blockedBody.remaining).toBe(0);
  });

  it("does not hand out scan budget to a group that did not opt in", async () => {
    const response = await app.request(`/v1/autoguard/groups/${CHAT_ID}/scans`, {
      method: "POST",
      headers: internalHeaders,
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.allowed).toBe(false);
    expect(body.remaining).toBe(0);
  });
});
