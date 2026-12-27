import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

function makeDirectoriesWritable(directory: string): void {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) chmodSync(directory, (stat.mode & 0o777) | 0o700);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) makeDirectoriesWritable(path.join(directory, entry.name));
  }
}

/** Best-effort cleanup for a directory allocated by this test run. */
export function removeTestTempDirectory(directory: string): void {
  try {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      makeDirectoriesWritable(directory);
      rmSync(directory, { recursive: true, force: true });
    }
  } catch (error) {
    console.warn("Could not remove test temporary directory", directory, error);
  }
}
