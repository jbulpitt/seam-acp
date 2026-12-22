import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  sweepExpiredHostSecrets,
  writeHostAttachment,
  writeHostSecret,
} from "../packages/bridge/src/host-files.js";
import * as hostFiles from "../packages/bridge/src/host-files.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { pino } from "pino";
import { BridgeHub } from "../packages/core/src/core/bridge-hub.js";
import { hashBridgeToken } from "../packages/core/src/core/bridge-pairing.js";
import { PROTOCOL_VERSION } from "../packages/adapters/src/command-bus.js";

describe("bridge host files", () => {
  it("uses host commands without an adapter for temporary staging and preserves normal attachment commands", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "seam-host-command-"));
    const server = createServer();
    const token = "temporary-attachment-fixture";
    const location = "synthetic-remote";
    const hub = new BridgeHub({ logger: pino({ level: "silent" }),
      config: { bridgePresets: new Map([[location, { id: location, tokenHash: hashBridgeToken(token) }]]) } as any,
      httpServer: server, mutation: {} as any, healthPort: 3000, dataDir: root,
      localBridgeTokenHash: hashBridgeToken("unused-local-fixture"),
    });
    let socket: WebSocket | undefined;
    try {
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/bridge`,
        { headers: { Authorization: `Bearer ${token}` } });
      const commands: string[] = [];
      const ready = new Promise<void>((resolve, reject) => socket!.on("message", async raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === "hello_ack") { frame.accepted ? resolve() : reject(new Error(frame.error)); return; }
        if (frame.type === "rpc") {
          socket!.send(JSON.stringify({ type: "rpc_reply", id: frame.id, ok: false, error: "no adapter installed" }));
          return;
        }
        if (frame.type !== "cmd") return;
        commands.push(frame.action);
        try {
          let result: unknown = null;
          if (frame.action === "writeAttachment" || frame.action === "writeTemporaryAttachment") {
            result = await hostFiles.writeHostAttachment({ requestedCwd: frame.payload.cwd, fallbackCwd: root,
              filename: frame.payload.filename, base64: frame.payload.base64,
              temporary: frame.action === "writeTemporaryAttachment" });
          } else if (frame.action === "removeTemporaryAttachment") {
            await hostFiles.removeTemporaryHostAttachment(frame.payload.path);
          } else throw new Error(`unexpected command ${frame.action}`);
          socket!.send(JSON.stringify({ type: "cmd_reply", cmdId: frame.cmdId, payload: result }));
        } catch (error) {
          socket!.send(JSON.stringify({ type: "cmd_reply", cmdId: frame.cmdId, error: String(error) }));
        }
      }));
      await once(socket, "open");
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "hello", protocolVersion: PROTOCOL_VERSION,
        bridgeId: location, instanceId: "fixture-instance", agents: [], host: { os: "linux", arch: "x64" } }));
      await ready;
      const text = "x".repeat(120 * 1024) + "WIRE-TAIL";
      const staged = await hub.writeAttachment(location, root, "stage.txt", Buffer.from(text), { temporary: true });
      expect(await readFile(staged.path, "utf8")).toBe(text);
      expect((await stat(staged.path)).mode & 0o777).toBe(0o600);
      await hub.removeTemporaryAttachment(location, staged.path);
      await expect(stat(staged.path)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(path.dirname(staged.path))).rejects.toMatchObject({ code: "ENOENT" });
      const normal = await hub.writeAttachment(location, root, "ordinary.txt", Buffer.from("ordinary attachment"));
      expect(normal.path).toBe(path.join(root, ".seam-attachments", "ordinary.txt"));
      expect(await readFile(normal.path, "utf8")).toBe("ordinary attachment");
      expect(commands).toEqual(["writeTemporaryAttachment", "removeTemporaryAttachment", "writeAttachment"]);
    } finally {
      if (socket && socket.readyState !== WebSocket.CLOSED) { socket.close(); await once(socket, "close"); }
      hub.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps temporary attachment bytes private and removes its owned directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "seam-temporary-attachment-"));
    try {
      const result = await writeHostAttachment({ requestedCwd: root, fallbackCwd: root,
        filename: "stage.txt", base64: Buffer.from("full stage tail").toString("base64"), temporary: true });
      expect(path.dirname(result.path)).not.toBe(path.join(root, ".seam-attachments"));
      expect((await stat(path.dirname(result.path))).mode & 0o777).toBe(0o700);
      expect((await stat(result.path)).mode & 0o777).toBe(0o600);
      expect(await readFile(result.path, "utf8")).toBe("full stage tail");
      await hostFiles.removeTemporaryHostAttachment(result.path);
      await expect(stat(result.path)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(path.dirname(result.path))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("writes attachments under the bridge cwd when the requested cwd is absent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "seam-host-file-"));
    const fallback = path.join(root, "workspace");
    await mkdir(fallback);
    try {
      const result = await writeHostAttachment({
        requestedCwd: path.join(root, "missing"),
        fallbackCwd: fallback,
        filename: "../report.pdf",
        base64: Buffer.from("pdf body").toString("base64"),
      });
      expect(result.path).toBe(path.join(fallback, ".seam-attachments", "report.pdf"));
      expect(await readFile(result.path, "utf8")).toBe("pdf body");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps secret values out of metadata, enforces 0600, and expires them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "seam-host-secret-"));
    const value = "do-not-log-this-value";
    try {
      const result = await writeHostSecret({
        root,
        threadId: "123456789012345678",
        name: "TOKEN",
        base64: Buffer.from(value).toString("base64"),
        expiresAt: 2_000,
      });
      expect((await stat(result.path)).mode & 0o777).toBe(0o600);
      expect(await readFile(result.path, "utf8")).toBe(value);
      const metadata = await readFile(result.path + ".meta.json", "utf8");
      expect(metadata).not.toContain(value);

      await sweepExpiredHostSecrets(root, 2_001);
      await expect(stat(result.path)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(result.path + ".meta.json")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
