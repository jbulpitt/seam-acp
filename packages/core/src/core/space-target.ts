/** Explicit Google Chat addresses do not share Discord's bare-ID namespace. */
export function parseSpaceTarget(value: string): string | undefined {
  const raw = value.trim();
  const resource = /^spaces\/([A-Za-z0-9_-]+)$/.exec(raw);
  if (resource) return resource[1];
  if (!raw.startsWith("https://")) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.hostname !== "chat.google.com") return undefined;
  const path = /^(?:\/u\/\d+)?\/(?:room|space|app\/chat)\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
  const hash = /^#(?:chat\/)?(?:space|room)\/([A-Za-z0-9_-]+)(?:\/.*)?$/.exec(url.hash);
  return path?.[1] ?? hash?.[1];
}

export function spaceTarget(id: string): string { return `spaces/${id.split(".")[0]}`; }
