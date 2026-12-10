import { describe, expect, it } from "vitest";
import { redactProbeText } from "@seam/adapters";

describe("diagnostic redaction overlap", () => {
  it.each([
    { text: "spawnSync /bin/ps ETIMEDOUT student@example.test", env: { NODE_ENV: "test" },
      expected: "spawnSync /bin/ps ETIMEDOUT [redacted]" },
    { text: "student@example.com", env: { NAME: "student" }, expected: "[redacted]" },
    { text: "student@example.com", env: {}, expected: "[redacted]" },
    { text: "prefix student@example.test suffix", env: { SECRET: "prefix student@example.test suffix" },
      expected: "[redacted]" },
    { text: "alpha-key-omega", env: { FIRST: "alpha-key", SECOND: "key-omega" }, expected: "[redacted]" },
    { text: "alpha-key-omega", env: { SECOND: "key-omega", FIRST: "alpha-key" }, expected: "[redacted]" },
    { text: "Authorization: Bearer sk-secret-diagnostic-canary-1234", env: { PART: "diagnostic-canary" },
      expected: "Authorization: [redacted]" },
    { text: "token=[redacted] [redacted] spawnSync /bin/ps ETIMEDOUT", env: { NODE_ENV: "test" },
      expected: "token=[redacted] [redacted] spawnSync /bin/ps ETIMEDOUT" },
  ])("redacts original overlapping spans in $text", ({ text, env, expected }) => {
    expect(redactProbeText(text, env)).toBe(expected);
  });

  it("keeps exact supplied secrets whole when credential patterns overlap them", () => {
    const secret = "private student@example.test suffix";
    expect(redactProbeText(`cause: ${secret}; safe`, undefined, [secret])).toBe("cause: [redacted]; safe");
  });

  it("keeps unchanged text and repeated redaction stable", () => {
    const env = { NODE_ENV: "test", SECRET: "opaque-secret-value" };
    const safe = redactProbeText("spawnSync /bin/ps ETIMEDOUT opaque-secret-value student@example.test [redacted]", env);
    expect(safe).toBe("spawnSync /bin/ps ETIMEDOUT [redacted] [redacted] [redacted]");
    expect(redactProbeText(safe, env)).toBe(safe);
  });
});
