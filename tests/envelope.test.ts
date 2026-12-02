import { describe, expect, it } from "vitest";
import {
  CliEnvelopeSchema,
  createEnvelope,
  formatEnvelopeJson,
  scrubSecrets,
  scrubString,
} from "../src/envelope.js";

describe("envelope & secret scrubbing", () => {
  it("produces a schema-valid deterministic JSON envelope", () => {
    const json = formatEnvelopeJson({
      ok: true,
      command: "preflight",
      store: "all",
      stage: "preflight",
      status: "READY",
      actionRequired: "none",
      errorCode: null,
      nextStep: null,
      details: { checksPassed: 4 },
    });

    expect(json).not.toContain("\n");
    const parsed = CliEnvelopeSchema.parse(JSON.parse(json));
    expect(parsed).toEqual({
      ok: true,
      command: "preflight",
      store: "all",
      stage: "preflight",
      status: "READY",
      actionRequired: "none",
      errorCode: null,
      nextStep: null,
      details: { checksPassed: 4 },
    });
  });

  it("scrubs bearer tokens, JWTs, PEM blocks, and CWS/AMO/PLAY/ASC inline secrets from strings", () => {
    const sample = [
      "Authorization: Bearer ya29.super-secret-token",
      "JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456",
      "CWS_CLIENT_SECRET=shhh-secret AMO_API_SECRET=amo-secret-value PLAY_SERVICE_ACCOUNT_JSON=sa-secret ASC_PRIVATE_KEY=p8-secret",
      "-----BEGIN EC PRIVATE KEY-----\nMIIEvAIBADANBg\n-----END EC PRIVATE KEY-----",
    ].join(" | ");

    const scrubbed = scrubString(sample);

    expect(scrubbed).not.toContain("ya29.super-secret-token");
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(scrubbed).not.toContain("shhh-secret");
    expect(scrubbed).not.toContain("amo-secret-value");
    expect(scrubbed).not.toContain("sa-secret");
    expect(scrubbed).not.toContain("p8-secret");
    expect(scrubbed).not.toContain("MIIEvAIBADANBg");
    expect(scrubbed).toContain("Bearer [REDACTED]");
    expect(scrubbed).toContain("CWS_CLIENT_SECRET=[REDACTED]");
    expect(scrubbed).toContain("AMO_API_SECRET=[REDACTED]");
    expect(scrubbed).toContain("PLAY_SERVICE_ACCOUNT_JSON=[REDACTED]");
    expect(scrubbed).toContain("ASC_PRIVATE_KEY=[REDACTED]");
  });

  it("accepts play, apple, and comma-separated mobile store scopes", () => {
    for (const store of ["play", "apple", "play,apple", "chrome,firefox,play,apple"]) {
      const parsed = CliEnvelopeSchema.parse(
        JSON.parse(
          formatEnvelopeJson({
            ok: true,
            command: "preflight",
            store,
            stage: "preflight",
            status: "READY",
            actionRequired: "none",
            errorCode: null,
            nextStep: null,
            details: {},
          }),
        ),
      );
      expect(parsed.store).toBe(store);
    }
  });

  it("recursively redacts sensitive object keys inside envelope details and nextStep", () => {
    const envelope = createEnvelope({
      ok: false,
      command: "deploy",
      store: "chrome",
      stage: "upload",
      status: "FAILED",
      actionRequired: "human",
      errorCode: "AUTH_FAILED",
      nextStep: "Refresh header Bearer secret-access-token before retrying.",
      details: {
        clientSecret: "top-secret",
        nested: {
          refresh_token: "1//0g-refresh-token",
          authorization: "Bearer raw-token",
          safeField: "keep-me",
        },
      },
    });

    expect(envelope.nextStep).toBe("Refresh header Bearer [REDACTED] before retrying.");
    expect(envelope.details).toEqual({
      clientSecret: "[REDACTED]",
      nested: {
        refresh_token: "[REDACTED]",
        authorization: "[REDACTED]",
        safeField: "keep-me",
      },
    });
  });

  it("handles circular references safely without throwing", () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    const result = scrubSecrets(circular) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.self).toBe("[CIRCULAR]");
  });
});
