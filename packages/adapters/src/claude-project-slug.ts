/**
 * Claude Code's folder name for a cwd under `<config>/projects`: each character
 * outside a-z, A-Z and 0-9 becomes `-`. Past 200 characters the name is cut and
 * suffixed with a hash of the original path.
 */
export function claudeProjectSlug(cwd: string): string {
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (slug.length <= 200) return slug;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = ((hash << 5) - hash + cwd.charCodeAt(i)) | 0;
  return `${slug.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}
