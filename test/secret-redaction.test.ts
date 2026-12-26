import { expect, it } from "vitest";
import { redactSecrets } from "../packages/core/src/core/service-status/http.js";

it.each([
  ["Incorrect API key provided: sk-FixtureKey0123456789abcdef.", "Incorrect API key provided: [redacted]."],
  ["sk-ant-api03-FixtureKey_0123456789-abcdef rejected", "[redacted] rejected"],
  [`{"api_key": "fixture-value", "model": "m"}`, `{"api_key": "[redacted]", "model": "m"}`],
  [`{"apiKey":"fixture-value"}`, `{"apiKey":"[redacted]"}`],
  ["Bearer FixtureToken rejected", "[redacted] rejected"],
  ["bearer fixture-token-value rejected", "[redacted] rejected"],
  ["token fixture0123456789.", "[redacted]"],
  [`body: "{\\"apiKey\\":\\"fixture-value\\"}"`, `body: "{\\"apiKey\\":\\"[redacted]\\"}"`],
])("redacts %s", (input, output) => expect(redactSecrets(input)).toBe(output));

it.each([
  "task-runner-configuration-for-the-nightly-build failed",
  "risk-assessment-of-the-deployment-pipeline-2026",
  "locale sk-SK is not supported",
  "the sk-learn-compatible-mode flag",
  `missing field "api_key" in request`,
  `{"apiKey": null}`,
  "token authentication failed",
  "Bearer Authentication is required.",
  "token expiration.",
])("leaves %s alone", text => expect(redactSecrets(text)).toBe(text));
