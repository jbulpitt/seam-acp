import os from "node:os";
import path from "node:path";
import { mkdirSync, mkdtempSync } from "node:fs";
import { afterAll, afterEach, beforeEach, inject, vi } from "vitest";
import { removeTestTempDirectory } from "./helpers/test-temp-directory.js";
import { createTestHolderScope } from "./helpers/test-slot-holders.mjs";

// Production imports must not read the operator's .env in non-live tests.
vi.mock("dotenv", async importOriginal => ({
  ...await importOriginal<typeof import("dotenv")>(),
  config: vi.fn(),
}));
vi.mock("dotenv/config", () => ({}));

// Deprioritise workers so live agent turns remain responsive.
try {
  os.setPriority(0, 15);
} catch {
  // Priority is an optimisation, never a test precondition.
}

// Keep only Vitest's worker identity; application values belong to fixtures.
for (const key of Object.keys(process.env)) {
  if (key !== "VITEST_POOL_ID" && key !== "VITEST_WORKER_ID") delete process.env[key];
}
process.env.VITEST = "true";
process.env.NODE_ENV = "test";
process.env.PATH = [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
process.env.TZ = "UTC";
const directory = mkdtempSync(path.join(inject("temporaryFiles"), "t-"));
process.env.TMPDIR = directory;
process.env.TMP = directory;
process.env.TEMP = directory;
const home = path.join(directory, "home");
mkdirSync(home);
process.env.HOME = home;
afterAll(() => removeTestTempDirectory(directory));

let holderScope: Awaited<ReturnType<typeof createTestHolderScope>> | undefined;
beforeEach(async () => {
  holderScope = await createTestHolderScope();
  process.env.SEAM_SLOT_HOLDER_PATH = holderScope.holderPath;
});
afterEach(async () => {
  await holderScope?.close();
  holderScope = undefined;
});
