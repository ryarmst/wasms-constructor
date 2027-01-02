// The exit test of phase C1: every way a page can send something, and what must not get out.
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Constructor } from "../src/constructor.js";
import { config, started, testServer, until, type TestServer } from "./app.js";

let app: TestServer;
let outside: TestServer;
let c: Constructor;
const S = "Anonymous";

const inPage = <T>(step: (p: Page) => Promise<T>) => {
  let result!: T;
  return c.inPage(S, "test", async (p) => void (result = await step(p))).then((r) => ({ ...r, result }));
};
const reached = (method: string, path: string) => app.hits.some((h) => h.method === method && h.url.startsWith(path));
const refused = (url: string) => c.policy.refusals.some((r) => r.url.startsWith(url));

beforeAll(async () => {
  [app, outside] = await Promise.all([testServer(), testServer()]);
  c = await started(config(app, "serviceWorkers: true"), {}, { maxBody: 100_000 }); // one of the nine kinds is a fetch in a service worker
});
afterAll(async () => {
  await c.stop();
  await Promise.all([app.close(), outside.close()]);
});
beforeEach(async () => {
  await inPage((p) => p.goto(`${app.origin}/blank`));
  for (const s of [app, outside]) s.hits.length = s.messages.length = 0;
  c.policy.refusals.length = 0;
});

describe("the nine kinds of request", () => {
  it("fetch", async () => {
    const { result } = await inPage((p) => p.evaluate(async () => [(await fetch("/api/orders/1", { method: "DELETE" })).status, (await fetch("/api/orders/1", { method: "POST" })).status]));
    expect(result).toEqual([403, 200]);
    expect(reached("DELETE", "/api/orders/1")).toBe(false);
    expect(reached("POST", "/api/orders/1")).toBe(true);
  });

  it("sendBeacon", async () => {
    await inPage((p) =>
      p.evaluate(() => {
        navigator.sendBeacon("/beacon/bad", JSON.stringify({ user: { role: "admin" } }));
        navigator.sendBeacon("/beacon/good", JSON.stringify({ event: "seen" }));
      }),
    );
    await until(() => reached("POST", "/beacon/good") && refused(`${app.origin}/beacon/bad`));
    expect(reached("POST", "/beacon/bad")).toBe(false);
  });

  it("fetch in a worker", async () => {
    const { result } = await inPage((p) =>
      p.evaluate(async () => {
        const worker = new Worker("/worker.js");
        const ask = (method: string) => new Promise((done) => ((worker.onmessage = (e) => done(e.data)), worker.postMessage({ url: "/api/worker", method })));
        return [await ask("DELETE"), await ask("GET")];
      }),
    );
    expect(result).toEqual([403, 200]);
    expect(reached("DELETE", "/api/worker")).toBe(false);
    expect(reached("GET", "/api/worker")).toBe(true);
  });

  it("fetch in a service worker", async () => {
    const { result } = await inPage((p) =>
      p.evaluate(async () => {
        await navigator.serviceWorker.register("/sw.js");
        const worker = (await navigator.serviceWorker.ready).active!;
        const ask = (method: string) => new Promise((done) => ((navigator.serviceWorker.onmessage = (e) => done(e.data)), worker.postMessage({ url: "/api/sw", method })));
        const answers = [await ask("DELETE"), await ask("GET")];
        for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
        return answers;
      }),
    );
    expect(result).toEqual([403, 200]);
    expect(reached("DELETE", "/api/sw")).toBe(false);
    expect(reached("GET", "/api/sw")).toBe(true);
  });

  it.each([
    ["a fetch", (p: Page, url: string) => p.evaluate((u) => fetch(u, { mode: "no-cors" }).catch(() => {}).then(() => {}), url)],
    ["an image", (p: Page, url: string) => p.evaluate((u) => new Promise<void>((done) => { const i = new Image(); i.onload = i.onerror = () => done(); i.src = u; }), url)],
    ["a frame", (p: Page, url: string) => p.evaluate((u) => new Promise<void>((done) => { const f = document.createElement("iframe"); f.onload = () => done(); f.src = u; document.body.append(f); }), url)],
    ["a navigation", (p: Page, url: string) => p.goto(url).then(() => {}, () => {})],
  ])("a redirect of %s to another host", async (_, go) => {
    const inside = `/redirect?to=${encodeURIComponent("/landed")}`;
    await inPage((p) => go(p, app.origin + inside));
    await until(() => reached("GET", "/landed"));
    await inPage((p) => go(p, `${app.origin}/redirect?to=${encodeURIComponent(`${outside.origin}/secret`)}`));
    await until(() => refused(`${outside.origin}/secret`));
    expect(outside.hits).toEqual([]);
  });

  it("a WebSocket to another host", async () => {
    const open = (url: string) => inPage((p) => p.evaluate((u) => new Promise((done) => { const s = new WebSocket(u); s.onopen = () => done("open"); s.onerror = () => done("failed"); }), url)).then((r) => r.result);
    expect(await open(outside.origin.replace("http", "ws"))).toBe("failed");
    expect(await open(app.origin.replace("http", "ws"))).toBe("open");
    expect(outside.hits).toEqual([]);
  });
});

describe("beyond single requests", () => {
  it("sends no UDP for WebRTC", async () => {
    const udp = createSocket("udp4");
    let packets = 0;
    udp.on("message", () => packets++);
    await new Promise<void>((done) => udp.bind(0, "127.0.0.1", done));
    const gather = (page: Page) =>
      page.evaluate(async (port) => {
        const peer = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
        peer.createDataChannel("x");
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise((done) => setTimeout(done, 1500));
        peer.close();
      }, (udp.address() as AddressInfo).port);
    await inPage(gather);
    udp.close();
    expect(packets).toBe(0);
  });

  it("refuses one WebSocket message and passes the next", async () => {
    c.recorder.save(S); // what the tests before this one sent
    const { result } = await inPage((p) =>
      p.evaluate(
        (url) =>
          new Promise<string[]>((done) => {
            const socket = new WebSocket(url, ["shop.v1"]);
            const got: string[] = [];
            socket.onopen = () => {
              socket.send(JSON.stringify({ action: "update", user: { role: "admin" } }));
              socket.send(new Uint8Array([1, 2, 3]));
              socket.send(JSON.stringify({ action: "subscribe" }));
            };
            socket.onmessage = (e) => (got.push(e.data), got.length === 2 && done([socket.protocol, ...got]));
          }),
        `${app.origin.replace("http", "ws")}/socket?room=1`,
      ),
    );
    expect(result).toEqual(["shop.v1", "welcome", 'echo {"action":"subscribe"}']);
    expect(app.messages).toEqual(['{"action":"subscribe"}']);
    expect(c.policy.refusals.map((r) => r.rule)).toEqual(["no identity changes (needs a person's approval)", "cannot be read (needs a person's approval)"]);
    // The application sees the page's own address, not the relay's.
    const hit = app.hits.find((h) => h.method === "WS")!;
    expect([hit.url, hit.headers.host, hit.headers.origin]).toEqual(["/socket?room=1", new URL(app.origin).host, app.origin]);

    // The HAR file has what was passed on, as Chrome's developer tools write it. What was refused never left.
    const socketsIn = (saved: ReturnType<typeof c.recorder.save>) => saved.flatMap((x) => (JSON.parse(readFileSync(x.har, "utf8")) as { log: { entries: Array<{ request: { method: string; url: string }; response: { status: number }; _webSocketMessages?: Array<{ type: string; opcode: number; data: string }> }> } }).log.entries).filter((e) => e._webSocketMessages);
    const [entry, ...others] = socketsIn(c.recorder.save(S));
    expect(others).toEqual([]);
    expect([entry!.request.method, entry!.request.url, entry!.response.status]).toEqual(["GET", `${app.origin.replace("http", "ws")}/socket?room=1`, 101]);
    expect(entry!._webSocketMessages!.map((m) => [m.type, m.opcode, m.data])).toEqual([["receive", 1, "welcome"], ["send", 1, '{"action":"subscribe"}'], ["receive", 1, 'echo {"action":"subscribe"}']]);
    c.leads.add({ kind: "request", url: `${app.origin.replace("http", "ws")}/socket`, from: [{ how: "script", where: "app.js:1" }] });
    c.leads.add({ kind: "path", url: `${app.origin}/socket`, from: [{ how: "response", where: "POST /ticket" }] });
    await inPage((p) => p.evaluate((u) => new Promise((done) => (new WebSocket(u).onmessage = done)), `${app.origin.replace("http", "ws")}/socket`));
    expect(c.leads.all.filter((l) => l.url.endsWith("/socket")).map((l) => l.status)).toEqual(["confirmed", "confirmed"]);
    c.recorder.save(S);
    // Each message is saved once.
    expect(socketsIn(c.recorder.save(S))).toEqual([]);
    // A script that is read only now names a WebSocket that opened before.
    const { lead } = c.leads.add({ kind: "request", method: "GET", url: `${app.origin.replace("http", "ws")}/socket`, from: [{ how: "script", where: "late.js:1" }] });
    expect(lead.status).toBe("open");
    await c.analyze(S);
    expect(c.leads.get(lead.id).status).toBe("confirmed");
  });

  it("refuses a body that is too large to read", async () => {
    const { result } = await inPage((p) =>
      p.evaluate(async () => {
        const send = (size: number) => fetch("/api/upload", { method: "POST", body: JSON.stringify({ role: "admin", filler: "x".repeat(size) }).replace("role", size > 100_000 ? "role" : "kind") }).then((r) => r.status, () => 0);
        return [await send(150_000), await send(10)];
      }),
    );
    expect(result).toEqual([403, 200]);
    expect(app.hits.filter((h) => h.url === "/api/upload")).toHaveLength(1);
    expect(c.policy.refusals[0]?.rule).toMatch(/^cannot be read/);
  });

  it("passes an event stream on while it is open, and keeps it", async () => {
    const { result } = await inPage((p) => p.evaluate(() => new Promise((done) => { const e = new EventSource("/events"); e.onmessage = (m) => (e.close(), done(m.data)); })));
    expect(result).toBe("first");
    await until(() => c.recorder.recent.some((r) => r.line === "GET /events 200"));
  });

  it("lets no other program use the proxy", async () => {
    const { server } = c.accessOf(S);
    const status = await new Promise((done, fail) => request({ host: "127.0.0.1", port: new URL(server).port, path: `${app.origin}/api/products`, headers: { host: new URL(app.origin).host } }, (r) => (r.resume(), done(r.statusCode))).on("error", fail).end());
    expect(status).toBe(407);
    expect(app.hits).toEqual([]);
  });
});

describe("addresses", () => {
  it("refuses hosts by the address they resolve to", async () => {
    const names: Record<string, string[]> = { "metadata.test": ["::ffff:169.254.169.254"], "inside.test": ["127.0.0.1"], "moved.test": ["127.0.0.1"] };
    const port = outside.port;
    const strict = await started(config(app, "", undefined, `targets: [{ origin: "${app.origin}" }, { origin: "http://moved.test:${port}" }], assets: [inside.test, metadata.test]`), {}, { lookup: async (h) => names[h] ?? [] });
    names["moved.test"] = ["93.184.215.14"];
    try {
      // moved.test is a target whose name points at a public address since the run began.
      const sent = await strict.send({ state: S, method: "GET", url: `http://moved.test:${port}/` });
      expect(sent).toMatchObject({ status: 502 });
      await strict.inPage(S, "test", async (p) => {
        await p.goto(`${app.origin}/blank`);
        await p.evaluate((port) => Promise.all(["https://inside.test", "https://metadata.test"].map((h) => new Promise<void>((done) => { const i = new Image(); i.onload = i.onerror = () => done(); i.src = `${h}:${port}/x.png`; }))), port);
      });
      const socket = await strict.inPage(S, "test", async (p) => {
        expect(await p.evaluate((u) => new Promise((done) => { const s = new WebSocket(u); s.onopen = () => done("open"); s.onerror = () => done("failed"); }), `ws://moved.test:${port}/`)).toBe("failed");
      });
      expect(socket.refused).toEqual([]);
      const log = (await import("node:fs")).readFileSync(`${strict.folder}/log.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === "connection-refused");
      expect(new Set(log.map((l) => `${l.host}: ${l.why}`))).toEqual(new Set(["moved.test: 93.184.215.14 is not a local address", "inside.test: 127.0.0.1 is not a public address", "metadata.test: ::ffff:169.254.169.254 is not a public address"]));
      expect(log.filter((l) => l.host === "moved.test").length).toBeGreaterThanOrEqual(2); // the request and the socket
      expect(outside.hits).toEqual([]);
    } finally {
      await strict.stop();
    }
  });
});
