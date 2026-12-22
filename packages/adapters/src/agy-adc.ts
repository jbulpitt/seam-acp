import fs from "node:fs";
import path from "node:path";

/** Only the configured Cloud agent receives these native CLI settings. */
export interface AgyAdcConfig {
  projectId: string;
  credentialsFile: string;
  home: string;
  location: string;
}

/** Messages contain configuration names and error codes, never credential JSON. */
export class AgyAdcError extends Error {}

export function agyAdcEnvironment(config: AgyAdcConfig): NodeJS.ProcessEnv {
  // The CLI gives the file's quota_project_id precedence over the environment.
  if (!path.isAbsolute(config.home) || !path.isAbsolute(config.credentialsFile)) {
    throw new AgyAdcError("AGY ADC home and credentialsFile must be absolute paths");
  }
  let text: string;
  try { text = fs.readFileSync(config.credentialsFile, "utf8"); }
  catch (error) {
    throw new AgyAdcError(`AGY ADC credentials file read failed (${(error as NodeJS.ErrnoException).code ?? "unknown"})`);
  }
  let adc: { type?: string; quota_project_id?: string };
  try { adc = JSON.parse(text) as typeof adc; }
  catch { throw new AgyAdcError("AGY ADC credentials file is not valid JSON"); }
  if (!adc || (adc.type !== "authorized_user" && adc.type !== "service_account")) {
    throw new AgyAdcError("AGY ADC credentials must be authorized_user or service_account");
  }
  if (adc.quota_project_id && adc.quota_project_id !== config.projectId) {
    throw new AgyAdcError("AGY ADC credentials quota_project_id differs from configured projectId");
  }
  fs.mkdirSync(path.join(config.home, ".gemini", "antigravity-cli"), { recursive: true });
  return {
    HOME: config.home,
    AGY_ADC_AUTH: "true",
    GOOGLE_APPLICATION_CREDENTIALS: config.credentialsFile,
    GOOGLE_CLOUD_QUOTA_PROJECT: config.projectId,
    GOOGLE_CLOUD_LOCATION: config.location,
  };
}
