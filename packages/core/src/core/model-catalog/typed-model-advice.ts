import type { CatalogBinding, ModelCatalogService } from "./service.js";

/** Advisory only: the provider still receives the user's typed identifier. */
export function typedModelWarnings(
  catalog: Pick<ModelCatalogService, "model" | "models">,
  binding: CatalogBinding,
  model: string,
  platform?: string,
): string[] {
  if (catalog.model(binding, model)) return [];
  const rows = catalog.models(binding);
  const subject = `${JSON.stringify(model)} is unverified for ${binding.agentId}@${binding.location}`;
  if (!rows.length) return [`⚠️ Model ${subject}: no catalog is available for this host, so its spelling cannot be checked; the provider will validate the typed id.`];
  const offered = rows.filter(row => row.availability === "available" && row.lifecycle !== "retired")
    .map(row => ({ id: row.id, distance: Math.min(...[row.id, ...row.aliases].map(id => editDistance(model, id))) }))
    .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id)).slice(0, 3).map(row => row.id);
  const warning = `⚠️ Model ${JSON.stringify(model)} is not offered in the current catalog for ${binding.agentId}@${binding.location}. It remains unverified; the provider will validate the typed id.`;
  if (!offered.length) return [`${warning} No available models are listed.`];
  const command = platform === "google-chat" ? `/model ${offered[0]}`
    : platform === "discord" ? `/seam config model id:${offered[0]}` : undefined;
  const suggestion = `Closest offered models: ${offered.map(id => `\`${id}\``).join(", ")}.`;
  return [`${warning} ${suggestion}${command ? ` To change the selection, use \`${command}\`.` : ""}`];
}

function editDistance(left: string, right: string): number {
  left = left.toLowerCase(); right = right.toLowerCase();
  let prior = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const next = [i];
    for (let j = 1; j <= right.length; j++) {
      next[j] = Math.min(next[j - 1]! + 1, prior[j]! + 1,
        prior[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
    prior = next;
  }
  return prior[right.length]!;
}
