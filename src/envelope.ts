import { z } from "zod";

export const CliCommandSchema = z.enum([
  "init",
  "preflight",
  "deploy",
  "status",
  "metadata",
  "skill",
  "browser",
  "screenshots",
]);
export type CliCommand = z.infer<typeof CliCommandSchema>;

export const TargetStoreSchema = z.enum(["chrome", "edge", "firefox", "play", "apple", "github"]);
export type TargetStore = z.infer<typeof TargetStoreSchema>;

const VALID_TARGET_STORES = new Set<string>(TargetStoreSchema.options);

export function isValidStoreScope(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "all") {
    return true;
  }
  const parts = trimmed.split(",");
  if (parts.length === 0) {
    return false;
  }
  const seen = new Set<string>();
  for (const part of parts) {
    if (!VALID_TARGET_STORES.has(part) || seen.has(part)) {
      return false;
    }
    seen.add(part);
  }
  return true;
}

export const StoreScopeSchema = z.string().trim().refine(isValidStoreScope, {
  message:
    'Store scope must be "all" or a comma-separated list of unique stores from: chrome, edge, firefox, play, apple, github.',
});
export type StoreScope = z.infer<typeof StoreScopeSchema>;

export const LifecycleStageSchema = z.enum([
  "config",
  "preflight",
  "metadata",
  "upload",
  "publish",
  "status",
  "skill",
  "browser",
  "screenshots",
]);
export type LifecycleStage = z.infer<typeof LifecycleStageSchema>;

export const ActionRequiredSchema = z.enum(["none", "agent", "human"]);
export type ActionRequired = z.infer<typeof ActionRequiredSchema>;

export const CliEnvelopeSchema = z.object({
  ok: z.boolean(),
  command: CliCommandSchema,
  store: StoreScopeSchema,
  stage: LifecycleStageSchema,
  status: z.string().min(1),
  actionRequired: ActionRequiredSchema,
  errorCode: z.string().min(1).nullable(),
  nextStep: z.string().min(1).nullable(),
  details: z.record(z.string(), z.unknown()),
});

export type CliEnvelope = z.infer<typeof CliEnvelopeSchema>;

const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_PATTERN =
  /(token|secret|password|passwd|authorization|api[-_]?key|private[-_]?key|credential|cookie|jwt|service[-_]?account)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  // Bearer / Basic / ApiKey auth headers
  /\b(Bearer|Basic|ApiKey)\s+[A-Za-z0-9\-._~+/]+=*/gi,
  // JWT tokens (header.payload.signature)
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // Inline key=value / key: value secrets for CWS_ / AMO_ / PLAY_ / ASC_ / EDGE_ / GITHUB_ / generic tokens
  /\b((?:CWS|AMO|PLAY|ASC|EDGE|GITHUB)_[A-Z0-9_]*(?:SECRET|TOKEN|KEY|JSON|P8))\s*[:=]\s*[^\s,'"]+/gi,
  // GitHub personal access / app tokens
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // PEM private key blocks
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

export function scrubString(input: string): string {
  let result = input;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, (_match, prefix: string | undefined) => {
      if (prefix && /^(?:Bearer|Basic|ApiKey)$/i.test(prefix)) {
        return `${prefix} ${REDACTED}`;
      }
      if (prefix && /^(?:CWS|AMO|PLAY|ASC|EDGE|GITHUB)_/i.test(prefix)) {
        return `${prefix}=${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return result;
}

export function scrubSecrets(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return scrubString(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[CIRCULAR]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubSecrets(item, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = REDACTED;
    } else {
      sanitized[key] = scrubSecrets(entry, seen);
    }
  }
  return sanitized;
}

export function createEnvelope(input: CliEnvelope): CliEnvelope {
  const scrubbedDetails = scrubSecrets(input.details);
  const parsed = CliEnvelopeSchema.parse({
    ...input,
    nextStep: input.nextStep === null ? null : scrubString(input.nextStep),
    details:
      typeof scrubbedDetails === "object" &&
      scrubbedDetails !== null &&
      !Array.isArray(scrubbedDetails)
        ? scrubbedDetails
        : {},
  });
  return parsed;
}

export function formatEnvelopeJson(envelope: CliEnvelope): string {
  return JSON.stringify(createEnvelope(envelope));
}
