import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { generateCACertificate } from "mockttp";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { config, started, type TestServer } from "./app.js";

let app: TestServer;
const messages: string[] = [];
const paths: string[] = [];

beforeAll(async () => {
  const { key, cert } = await generateCACertificate();
  const server = createServer({ key, cert }, (request, response) => {
    paths.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>TLS</title>");
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (s) => s.on("message", (m) => (messages.push(m.toString()), s.send(`echo ${m}`))));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  app = { origin: `https://127.0.0.1:${port}`, port, close: async () => (sockets.clients.forEach((s) => s.terminate()), server.closeAllConnections(), void server.close()) } as TestServer;
});
afterAll(() => app.close());

it("reads and decides HTTPS and secure WebSockets", async () => {
  const c = await started(config(app, "invalidCertificates: true"));
  try {
    let result: unknown;
    await c.inPage("Anonymous", "test", async (p) => {
      await p.goto(app.origin);
      result = await p.evaluate(async (url) => {
        const deleted = (await fetch("/api/1", { method: "DELETE" })).status;
        const socket = new WebSocket(url);
        await new Promise((done, fail) => ((socket.onopen = done), (socket.onerror = () => fail(new Error("no socket")))));
        socket.send('{"role":"admin"}');
        socket.send('{"a":1}');
        return [deleted, await new Promise((done) => (socket.onmessage = (e) => done(e.data)))];
      }, app.origin.replace("https", "wss"));
    });
    expect(result).toEqual([403, 'echo {"a":1}']);
    expect(messages).toEqual(['{"a":1}']);
    expect(paths.filter((p) => p.startsWith("DELETE"))).toEqual([]);
    expect(await c.send({ state: "Anonymous", method: "GET", url: "/direct" })).toMatchObject({ status: 200 });
  } finally {
    await c.stop();
  }
});

it("does not accept an invalid certificate unless told to", async () => {
  const c = await started(config(app));
  try {
    const before = paths.length;
    expect(await c.send({ state: "Anonymous", method: "GET", url: "/direct" })).toMatchObject({ status: 502 });
    expect(paths).toHaveLength(before);
  } finally {
    await c.stop();
  }
});
