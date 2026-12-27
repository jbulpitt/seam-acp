import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { removeTestTempDirectory } from "./helpers/test-temp-directory.js";

it("removes read-only fixture directories without modifying symlink targets", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-target-"));
  try {
    const nested = path.join(root, "immutable", "release");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "fixture"), "test");
    fs.writeFileSync(path.join(outside, "fixture"), "keep");
    fs.chmodSync(outside, 0o500);
    fs.symlinkSync(outside, path.join(nested, "link"), "dir");
    fs.chmodSync(nested, 0o500);
    fs.chmodSync(path.dirname(nested), 0o500);

    removeTestTempDirectory(root);

    expect(fs.existsSync(root)).toBe(false);
    expect(fs.statSync(outside).mode & 0o777).toBe(0o500);
    expect(fs.readFileSync(path.join(outside, "fixture"), "utf8")).toBe("keep");
  } finally {
    removeTestTempDirectory(root);
    removeTestTempDirectory(outside);
  }
});


it("reports an unexpected cleanup error without throwing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-error-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const file = path.join(root, "file");
    fs.writeFileSync(file, "fixture");
    const invalid = path.join(file, "child");

    expect(() => removeTestTempDirectory(invalid)).not.toThrow();
    expect(warn).toHaveBeenCalledWith("Could not remove test temporary directory", invalid,
      expect.objectContaining({ code: "ENOTDIR" }));
  } finally {
    warn.mockRestore();
    removeTestTempDirectory(root);
  }
});
