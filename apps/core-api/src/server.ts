import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { VerifyRequestSchema } from "@sigi/shared-types";

const app = new Hono();
const startedAt = Date.now();

app.get("/health", (c) => {
  return c.json({
    status: "ok",
    sqlite: "ok",
    circuit_breakers: {
      SN34_BITMIND: "closed",
      SN22_DESEARCH: "closed",
      SN23_TRISHOOL: "closed",
      SN4_TARGON: "closed",
      SN64_CHUTES: "closed",
    },
    uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
  });
});

app.post("/v1/verify", async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = VerifyRequestSchema.safeParse(body);
  if (!parsed.success) {
    const teeOnly = parsed.error.issues.some(
      (i) => i.message === "PRIVATE_TEE_TEXT_ONLY"
    );
    if (teeOnly) {
      return c.json(
        {
          error: {
            code: "PRIVATE_TEE_TEXT_ONLY",
            message:
              "Private Mode TEE is only supported for text inputs on Chrome Extension and MCP.",
          },
        },
        422
      );
    }
    return c.json(
      {
        error: {
          code: "INVALID_PAYLOAD",
          message: parsed.error.issues[0]?.message ?? "Invalid request payload",
        },
      },
      400
    );
  }

  return c.json(
    {
      error: {
        code: "PRIVATE_TEE_UNAVAILABLE",
        message: "Subnet adapters pending Phase 2 wiring.",
      },
    },
    503
  );
});

export { app };

if (process.env.NODE_ENV !== "test") {
  const port = Number(process.env.PORT ?? 8787);
  serve({ fetch: app.fetch, port }, () => {
    console.log(`Sigi Core API listening on http://0.0.0.0:${port}`);
  });
}
