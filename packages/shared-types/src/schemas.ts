import { z } from "zod";

export const SurfaceOriginSchema = z.enum([
  "telegram",
  "chrome_extension",
  "mcp_server",
]);

const BaseOptionsSchema = z
  .object({
    private_mode_tee: z.boolean().default(false),
    language: z.enum(["id", "en"]).default("id"),
  })
  .default({ private_mode_tee: false, language: "id" });

export const VerifyRequestSchema = z
  .discriminatedUnion("content_type", [
    z.object({
      request_id: z.string().uuid(),
      surface: SurfaceOriginSchema,
      content_type: z.literal("text"),
      payload: z.object({ text: z.string().min(3).max(4000) }),
      options: BaseOptionsSchema,
    }),
    z.object({
      request_id: z.string().uuid(),
      surface: SurfaceOriginSchema,
      content_type: z.literal("url"),
      payload: z.object({
        url: z.string().url().max(2048),
        text: z.string().max(4000).optional(),
      }),
      options: BaseOptionsSchema,
    }),
    z.object({
      request_id: z.string().uuid(),
      surface: SurfaceOriginSchema,
      content_type: z.literal("image"),
      payload: z
        .object({
          media_url: z.string().url().max(2048).optional(),
          media_base64: z.string().max(5_500_000).optional(),
          mime_type: z.enum(["image/jpeg", "image/png", "image/webp"]),
          text: z.string().max(4000).optional(),
          url: z.string().url().max(2048).optional(),
        })
        .refine((p) => Boolean(p.media_url || p.media_base64), {
          message: "Either media_url or media_base64 is required",
        }),
      options: BaseOptionsSchema,
    }),
  ])
  .superRefine((req, ctx) => {
    if (req.options.private_mode_tee) {
      if (req.surface === "telegram" || req.content_type !== "text") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PRIVATE_TEE_TEXT_ONLY",
          path: ["options", "private_mode_tee"],
        });
      }
    }
  });

export const SubnetIdSchema = z.enum([
  "SN34_BITMIND",
  "SN22_DESEARCH",
  "SN23_TRISHOOL",
  "SN4_TARGON",
  "SN64_CHUTES",
]);

export const OverrideCodeSchema = z.enum([
  "MALICIOUS_SCAM_INTENT",
  "HIGH_CONFIDENCE_DEEPFAKE",
  "RECYCLED_MEDIA_CONTEXT",
  "PRIMARY_SUBNET_UNAVAILABLE",
]);

export const ErrorCodeSchema = z.enum([
  "INVALID_PAYLOAD",
  "UNAUTHORIZED",
  "SSRF_BLOCKED",
  "MEDIA_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "MEDIA_FETCH_FAILED",
  "PRIVATE_TEE_TEXT_ONLY",
  "QUOTA_EXCEEDED",
  "GLOBAL_DAILY_CAP_REACHED",
  "PRIVATE_TEE_UNAVAILABLE",
  "INTERNAL_ERROR",
]);

export const ErrorResponseSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    retry_after_seconds: z.number().int().positive().optional(),
  }),
});

export const SubnetSignalSchema = z.object({
  subnet: SubnetIdSchema,
  status: z.enum(["ok", "timeout", "fallback", "skipped", "circuit_open"]),
  risk_score: z.number().min(0).max(1).nullable(),
  latency_ms: z.number().int().nonnegative(),
  cost_usd: z.number().nonnegative(),
  summary: z.string(),
});

export const VerdictStatusSchema = z.enum([
  "SAFE",
  "SUSPICIOUS",
  "DANGER",
  "UNVERIFIED",
]);

export const VerdictCardSchema = z
  .object({
    schema_version: z.literal("2.1.0"),
    request_id: z.string().uuid(),
    content_hash: z.string().nullable(),
    cached: z.boolean(),
    private_mode_used: z.boolean(),
    verdict: z.object({
      status: VerdictStatusSchema,
      trust_score: z.number().int().min(0).max(100).nullable(),
      confidence: z.number().min(0).max(1),
      overrides_triggered: z.array(OverrideCodeSchema),
      headline: z.string(),
      reasons: z.array(z.string()).min(1).max(3),
    }),
    sources: z.array(
      z.object({
        title: z.string(),
        url: z.string().url(),
        platform: z.enum(["x", "reddit", "web"]),
        snippet: z.string().max(400).optional(),
        published_at: z.string().datetime({ offset: true }).optional(),
      })
    ),
    signals: z.array(SubnetSignalSchema).length(5),
    telemetry: z.object({
      total_latency_ms: z.number().int().nonnegative(),
      estimated_cost_usd: z.number().nonnegative(),
    }),
  })
  .superRefine((card, ctx) => {
    const isUnverified = card.verdict.status === "UNVERIFIED";
    if (isUnverified && card.verdict.trust_score !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "trust_score must be null when UNVERIFIED",
      });
    }
    if (
      !isUnverified &&
      (card.verdict.trust_score === null || card.verdict.reasons.length !== 3)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Non-UNVERIFIED verdict requires trust_score and 3 reasons",
      });
    }
  });

export const QuotaResponseSchema = z.object({
  bucket_key: z.string(),
  hourly: z.object({
    used: z.number().int(),
    limit: z.number().int(),
    reset_at_unix: z.number().int(),
  }),
  daily: z.object({
    used: z.number().int(),
    limit: z.number().int(),
    reset_at_unix: z.number().int(),
  }),
  // `null` means the subnet has no global daily cap, so it can never be
  // exhausted (SPEC 3.4 only caps the metered subnets).
  global_subnet_remaining: z.record(
    SubnetIdSchema,
    z.number().int().nonnegative().nullable()
  ),
});

/**
 * Auto-Guard group state (SPEC 3.2.5 / issue #17). `enabled` is the opt-in
 * flag a group admin toggles with `/autoguard on|off`; `scan_count` is the
 * number of escalated scans already spent today in that group.
 */
export const AutoguardGroupStateSchema = z.object({
  chat_id: z.string().min(1),
  enabled: z.boolean(),
  enabled_by_user_id: z.string(),
  window_date: z.string().min(1),
  scan_count: z.number().int().nonnegative(),
});

/** Body of the opt-in toggle; only a group admin may send it. */
export const AutoguardGroupUpdateSchema = z.object({
  enabled: z.boolean(),
  enabled_by_user_id: z.string().regex(/^\d{1,20}$/),
});

/** Result of consuming one slot from the 15 escalated scans/group/day cap. */
export const AutoguardScanQuotaSchema = z.object({
  allowed: z.boolean(),
  scan_count: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
});

export const HealthResponseSchema = z.object({
  status: z.enum(["ok", "degraded", "down"]),
  sqlite: z.enum(["ok", "error"]),
  circuit_breakers: z.record(
    SubnetIdSchema,
    z.enum(["closed", "open", "half_open"])
  ),
  uptime_seconds: z.number().int().nonnegative(),
});

export const McpToolSchemas = {
  verify_claim: z.object({
    claim: z.string().min(3).max(4000),
    source_url: z.string().url().max(2048).optional(),
    language: z.enum(["id", "en"]).default("id"),
  }),
  verify_image: z
    .object({
      media_url: z.string().url().max(2048).optional(),
      media_base64: z.string().max(5_500_000).optional(),
      mime_type: z.enum(["image/jpeg", "image/png", "image/webp"]),
      caption: z.string().max(4000).optional(),
      language: z.enum(["id", "en"]).default("id"),
    })
    .refine((p) => Boolean(p.media_url || p.media_base64)),
  grounded_research: z.object({
    query: z.string().min(3).max(1000),
    language: z.enum(["id", "en"]).default("id"),
  }),
  private_verify: z.object({
    text: z.string().min(3).max(4000),
    language: z.enum(["id", "en"]).default("id"),
  }),
};

export type VerifyRequest = z.infer<typeof VerifyRequestSchema>;
export type VerdictCard = z.infer<typeof VerdictCardSchema>;
export type VerdictStatus = z.infer<typeof VerdictStatusSchema>;
export type SubnetId = z.infer<typeof SubnetIdSchema>;
export type SubnetSignal = z.infer<typeof SubnetSignalSchema>;
export type OverrideCode = z.infer<typeof OverrideCodeSchema>;
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
export type QuotaResponse = z.infer<typeof QuotaResponseSchema>;
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
export type AutoguardGroupState = z.infer<typeof AutoguardGroupStateSchema>;
export type AutoguardGroupUpdate = z.infer<typeof AutoguardGroupUpdateSchema>;
export type AutoguardScanQuota = z.infer<typeof AutoguardScanQuotaSchema>;
