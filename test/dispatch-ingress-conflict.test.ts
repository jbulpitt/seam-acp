/**
 * #1320 — nearly every job warned "ingress conflicts with SQL": the row keeps
 * the producer's object, the queued file is parsed, and the two were compared
 * as JSON strings.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { SessionStore } from "../packages/core/src/core/session-store.js";
import { DispatchWatcher } from "../packages/core/src/core/dispatch/watcher.js";
import {
  dispatchDirs,
  dispatchSpecConflicts,
  enqueueDispatchSpec,
  parseDispatchSpec,
  type DispatchSpec,
} from "../packages/core/src/core/dispatch/types.js";
import type { Logger } from "../packages/core/src/lib/logger.js";

/** Keys in a producer's order, with a false value the parser leaves out. */
const produced: DispatchSpec = {
  id: "job-1",
  target: "thread-1",
  kind: "handoff",
  correlationId: "job-1",
  session: "live",
  prompt: "do the thing",
  interrupt: { fresh: false },
  createdUtc: "2026-09-22T04:39:00.000Z",
  restricted: false,
};

let dataDir: string;
let store: SessionStore;
let watcher: DispatchWatcher | undefined;

afterEach(async () => {
  watcher?.stop();
  await watcher?.drain();
  watcher = undefined;
  store?.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

/** Admit `produced` as a producer does, optionally edit its queued file, then
 *  claim it and return the conflict warnings. */
async function claim(edit?: (file: Record<string, unknown>) => void) {
  dataDir = await mkdtemp(path.join(tmpdir(), "seam-1320-"));
  store = new SessionStore(path.join(dataDir, "w.db"));
  await enqueueDispatchSpec(dataDir, produced, store.turnAttempts);
  if (edit) {
    const file = path.join(dispatchDirs(dataDir).pending, "job-1.json");
    const body = JSON.parse(await readFile(file, "utf8"));
    edit(body);
    await writeFile(file, JSON.stringify(body), "utf8");
  }
  const warnings: Array<{ fields?: string[] }> = [];
  const logger = {
    child() { return logger; },
    info() {}, error() {}, debug() {}, trace() {}, fatal() {},
    warn(data: { fields?: string[] }, message: string) {
      if (message.includes("ingress conflicts with SQL")) warnings.push(data);
    },
  } as unknown as Logger;
  const onDispatch = vi.fn(async (_spec: DispatchSpec) => ({ output: "ran", stopReason: "end_turn" }));
  watcher = new DispatchWatcher({ dataDir, logger, attempts: store.turnAttempts, onDispatch });
  await watcher.start();
  await vi.waitFor(() => expect(onDispatch).toHaveBeenCalledTimes(1));
  return { warnings, ran: onDispatch.mock.calls[0]![0] };
}

describe("#1320 ingress conflict warning", () => {
  it("is silent for a job claimed as it was queued", async () => {
    expect((await claim()).warnings).toEqual([]);
  });

  it("names the fields that really differ, and runs the saved job", async () => {
    const { warnings, ran } = await claim(file => {
      file.prompt = "something else";
      file.model = "another-model";
    });
    expect(warnings).toHaveLength(1);
    expect([...warnings[0]!.fields!].sort()).toEqual(["model", "prompt"]);
    expect(ran.prompt).toBe("do the thing");
  });

  it("ignores the time stamped on a file that carries none", () => {
    const raw = JSON.stringify({ target: "thread-1", prompt: "do the thing" });
    const saved = { ...parseDispatchSpec("job-2", raw), createdUtc: "2026-01-01T00:00:00.000Z" };
    expect(dispatchSpecConflicts(saved, parseDispatchSpec("job-2", raw))).toEqual([]);
  });

  it("ignores attachment details the parser does not keep", () => {
    const saved = {
      ...produced,
      voiceNotes: { speakerLabel: "user", attachments: [
        { id: "a1", filename: "a.ogg", contentType: "audio/ogg", size: 1, url: "https://example.invalid/a.ogg" },
      ] },
    } as DispatchSpec;
    const queued = parseDispatchSpec("job-1", JSON.stringify(saved));
    expect(dispatchSpecConflicts(saved, queued)).toEqual([]);
  });
});
