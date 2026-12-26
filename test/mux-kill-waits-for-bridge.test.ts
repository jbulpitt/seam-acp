/** A person's kill asked for while the bridge is away reaches it first on reconnect (#1406). */
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { makeMux } from "@seam/adapters";

const servers: Server[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) { socket.on("error", () => {}); socket.terminate(); }
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
});

/** The controller's end of a real socket, plus the frames the bridge's end receives. */
async function bridge() {
  const http = createServer();
  servers.push(http);
  const wss = new WebSocketServer({ server: http });
  await new Promise<void>((done) => http.listen(0, done));
  const frames: Array<{ slot?: number; type: string }> = [];
  const serverWs = await new Promise<WebSocket>((done) => {
    wss.on("connection", done);
    const client = new WebSocket(`ws://127.0.0.1:${(http.address() as { port: number }).port}`);
    client.on("error", () => {});
    client.on("message", (data) => frames.push(JSON.parse(data.toString())));
    sockets.push(client);
  });
  return { serverWs, frames };
}

const tick = () => new Promise((done) => setTimeout(done, 50));

describe("a kill while the bridge is away", () => {
  it("is sent before anything else when the bridge returns, once, only if a person asked", async () => {
    const mux = makeMux({ id: "test-bridge" } as never);
    const first = await bridge();
    mux.attach(first.serverWs);
    const stopped = mux.spawn() as ReturnType<typeof mux.spawn> & { slot: number };
    const next = mux.spawn() as ReturnType<typeof mux.spawn> & { slot: number };
    const timedOut = mux.spawn() as ReturnType<typeof mux.spawn> & { slot: number };
    first.serverWs.close();
    await tick();

    stopped.stdin!.write("cancel\n");
    next.stdin!.write("next prompt\n");
    mux.holdKill(stopped.slot);
    stopped.kill();
    timedOut.kill();
    expect(mux.killHeld(stopped.slot)).toBe(true);
    expect(mux.killHeld(timedOut.slot)).toBe(false);

    const second = await bridge();
    mux.attach(second.serverWs);
    await tick();
    expect(second.frames.filter((frame) => frame.slot !== undefined)).toMatchObject([
      { slot: stopped.slot, type: "kill", forceAfterGrace: true },
      { slot: next.slot, type: "data" },
    ]);

    const third = await bridge();
    mux.attach(third.serverWs);
    await tick();
    expect(third.frames.filter((frame) => frame.type === "kill")).toEqual([]);
  });
});
