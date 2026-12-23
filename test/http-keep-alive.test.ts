import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { pino } from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { SeamMcpServer } from "../packages/core/src/core/mcp/seam-mcp-server.js";
import { startHealthServer } from "../packages/core/src/lib/health.js";
import { SHUTDOWN_EXIT_FALLBACK_MS } from "../packages/core/src/lib/shutdown-budget.js";
import type { Logger } from "../packages/core/src/lib/logger.js";

const logger = pino({ level: "silent" }) as unknown as Logger;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function mcpServer(): Promise<number> {
  const server = new SeamMcpServer({ logger } as never);
  await server.start();
  cleanups.push(() => server.stop({ timeoutMs: 1000 }));
  return server.port;
}

async function healthServer(onMcp?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) {
  const server = startHealthServer(0, logger, { ...(onMcp ? { onMcp } : {}) });
  await once(server, "listening");
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, port: (server.address() as AddressInfo).port };
}

/** One raw connection, so nothing on the client side decides when to drop it. */
async function connect(port: number) {
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  cleanups.push(() => socket.destroy());
  let received = "";
  socket.on("data", (chunk) => (received += chunk.toString()));
  socket.on("error", () => {});
  return {
    async post(): Promise<string> {
      received = "";
      socket.write("POST /nowhere HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n");
      const deadline = Date.now() + 2000;
      while (!received.includes("\r\n\r\n") && !socket.destroyed && Date.now() < deadline) await sleep(20);
      return received;
    },
  };
}

describe("idle HTTP connections (#1354)", () => {
  it("answers a second request on a connection idle past Node's default", async () => {
    const health = await healthServer();
    const connections = await Promise.all([connect(await mcpServer()), connect(health.port)]);
    for (const connection of connections) {
      expect(await connection.post()).toMatch(/^HTTP\/1\.1 /);
    }
    // Node's default closed it after 6s.
    await sleep(7000);
    for (const connection of connections) {
      expect(await connection.post()).toMatch(/^HTTP\/1\.1 /);
    }
  }, 20_000);

  it("does not let a connection that goes idle during shutdown hold up close()", async () => {
    let release!: () => void;
    let admitted!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const arrived = new Promise<void>((resolve) => (admitted = resolve));
    const { server, port } = await healthServer(async (_req, res) => {
      admitted();
      await held;
      res.end("done");
    });
    const agent = new http.Agent({ keepAlive: true });
    cleanups.push(() => agent.destroy());
    const answered = new Promise<void>((resolve, reject) => {
      http
        .request({ port, host: "127.0.0.1", path: "/mcp", method: "POST", agent }, (res) => {
          res.resume();
          res.on("end", () => resolve());
        })
        .on("error", reject)
        .end();
    });
    await arrived;

    server.closeIngress();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    release();
    await answered;
    const outcome = await Promise.race([
      closed.then(() => "closed"),
      sleep(SHUTDOWN_EXIT_FALLBACK_MS - 1000, "still open"),
    ]);
    expect(outcome).toBe("closed");
  }, 15_000);
});
