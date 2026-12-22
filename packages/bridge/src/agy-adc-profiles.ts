import path from "node:path";
import { realpathSync, existsSync } from "node:fs";
import type { AgyAdcConfig } from "@seam/adapters";

export interface AgyAdcProfileConfig extends AgyAdcConfig {
  id: string;
  displayName?: string;
  defaultModel: string;
}
export type AgyAdcProfileEntry = { profile: AgyAdcProfileConfig } | { id: string; missing: string[] };

/** Parse each entry separately so one incomplete profile cannot hide its peers. */
export function readAgyAdcProfiles(raw: string | undefined, consumerHome: string): AgyAdcProfileEntry[] {
  if (!raw?.trim()) return [];
  let values: unknown;
  try { values = JSON.parse(raw); }
  catch { return [{ id: "google-cloud", missing: ["AGY_ADC_PROFILES (JSON array)"] }]; }
  if (!Array.isArray(values)) return [{ id: "google-cloud", missing: ["AGY_ADC_PROFILES (JSON array)"] }];
  const canonical = (p: string) => existsSync(p) ? realpathSync(p) : path.resolve(p);
  const usedIds = new Set(["agy", "claude", "copilot", "codex", "grok"]);
  const usedHomes = new Set([canonical(consumerHome)]);
  const usedCredentials = new Set<string>();
  return values.map((value, i): AgyAdcProfileEntry => {
    const entry = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const str = (key: string) => typeof entry[key] === "string" ? entry[key].trim() : "";
    const id = str("id") || `google-cloud-${i + 1}`;
    const missing = ["id", "projectId", "credentialsFile", "home"].filter(key => !str(key)).map(key => `AGY_ADC_PROFILES[${i}].${key}`);
    for (const key of ["credentialsFile", "home"]) {
      if (str(key) && !path.isAbsolute(str(key))) missing.push(`AGY_ADC_PROFILES[${i}].${key} (absolute path)`);
    }
    if (usedIds.has(id)) missing.push(`AGY_ADC_PROFILES[${i}].id (distinct agent)`);
    const home = str("home");
    if (home && usedHomes.has(canonical(home))) missing.push(`AGY_ADC_PROFILES[${i}].home (separate HOME)`);
    const credentials = str("credentialsFile");
    if (credentials && usedCredentials.has(canonical(credentials))) missing.push(`AGY_ADC_PROFILES[${i}].credentialsFile (separate credentials)`);
    if (missing.length) return { id, missing };
    usedIds.add(id); usedHomes.add(canonical(home)); usedCredentials.add(canonical(credentials));
    return { profile: { id, projectId: str("projectId"), credentialsFile: credentials, home,
      location: str("location") || "global", defaultModel: str("defaultModel") || "gemini-4-neon-high",
      ...(str("displayName") ? { displayName: str("displayName") } : {}) } };
  });
}
