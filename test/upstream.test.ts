// Everything through a proxy: what it is asked for, what is still checked here, and that nothing goes past it.
import { createServer as createHttp } from "node:http";
import { createRequire } from "node:module";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Constructor } from "../src/constructor.js";
import { connectThrough } from "../src/upstream.js";
import { config, started, testServer, type TestServer } from "./app.js";

const PUBLIC = "93.184.215.14";
let app: TestServer;
beforeAll(async () => void (app = await testServer()));
afterAll(() => app.close());

interface Proxy {
  url: (scheme: string) => string;
  asked: string[];
  close: () => Promise<void>;
}
const listening = async (server: Server, asked: string[]): Promise<Proxy> => {
  const sockets = new Set<Socket>();
  server.on("connection", (s: Socket) => void sockets.add(s.on("error", () => {})));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: (scheme) => `${scheme}://127.0.0.1:${port}`, asked, close: () => new Promise((done) => (sockets.forEach((s) => s.destroy()), server.close(() => done()))) };
};
const join = (a: Socket, b: Socket) => void a.on("error", () => b.destroy()).on("close", () => b.destroy()).pipe(b);

/** Writes down the address it is asked for, and always leads to the test application. */
const socks = (answer = 0, slowly = false) => {
  const asked: string[] = [];
  return listening(
    createServer((client) => {
      client.once("data", () => {
        client.write(Buffer.from([5, 0]));
        client.once("data", (d) => {
          client.pause();
          const size = d[3] === 1 ? 4 : d[3] === 4 ? 16 : d[4]! + 1;
          const to = d.subarray(4, 4 + size);
          asked.push(`${d[3] === 1 ? to.join(".") : d[3] === 4 ? to.toString("hex") : to.subarray(1).toString()}:${d.readUInt16BE(4 + size)}`);
          if (answer) return void client.end(Buffer.from([5, answer, 0, 1, 0, 0, 0, 0, 0, 0]));
          const upstream = connect(app.port, "127.0.0.1", async () => {
            // A name as the bound address, and in pieces, as some proxies answer.
            const reply = slowly ? Buffer.from([5, 0, 0, 3, 3, 97, 98, 99, 0, 80]) : Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
            for (const part of slowly ? [...reply].map((b) => Buffer.from([b])) : [reply]) {
              client.write(part);
              if (slowly) await new Promise((r) => setTimeout(r, 5));
            }
            join(client, upstream);
            join(upstream, client);
          });
        });
      });
    }),
    asked,
  );
};
const http = (status = 200) => {
  const asked: string[] = [];
  const server = createHttp((_, r) => void r.writeHead(405).end());
  server.on("connect", (request, client: Socket) => {
    asked.push(request.url!);
    if (status !== 200) return void client.end(`HTTP/1.1 ${status} No\r\n\r\n`);
    const upstream = connect(app.port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\nVia: test\r\n\r\n");
      join(client, upstream);
      join(upstream, client);
    });
  });
  return listening(server, asked);
};

/** Every name that something in this process looks up on this machine. */
const lookedUp: string[] = [];
const dns = createRequire(import.meta.url)("node:dns") as typeof import("node:dns");
beforeEach(() => {
  lookedUp.length = 0;
  app.hits.length = 0;
  for (const [on, name] of [[dns, "lookup"], [dns, "resolve"], [dns, "resolve4"], [dns.promises, "lookup"], [dns.promises, "resolve"]] as const) {
    const real = (on as never)[name] as (...args: unknown[]) => unknown;
    vi.spyOn(on as unknown as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation((...args) => (lookedUp.push(String(args[0])), real.apply(on, args)));
  }
});
afterEach(() => void vi.restoreAllMocks());

const at = (origin: string, proxy: string, more = "", isPublic = true) => config(app, `upstreamProxy: { url: "${proxy}"${more} }`, undefined, `targets: [{ origin: "${origin}", public: ${isPublic} }]`);
const get = (c: Constructor, url: string) => c.send({ state: "Anonymous", method: "GET", url });
const TRUSTED = ", checksAddresses: true";

describe("a proxy", () => {
  it.each([
    ["socks5", "", `${PUBLIC}:80`],
    ["http", "", `${PUBLIC}:80`],
    ["socks5h", TRUSTED, "shop.test:80"],
    ["http", TRUSTED, "shop.test:80"],
  ])("%s%s gets every connection: pages, direct requests and WebSockets", async (scheme, more, address) => {
    const proxy = await (scheme === "http" ? http() : socks());
    const asked: string[] = [];
    const c = await started(at("http://shop.test", proxy.url(scheme), more), {}, { lookup: async (h) => (asked.push(h), [PUBLIC]) });
    try {
      expect(await get(c, "http://shop.test/api/direct")).toMatchObject({ status: 200 });
      await c.inPage("Anonymous", "test", async (p) => {
        await p.goto("http://shop.test/", { waitUntil: "load" });
        await p.evaluate(() => new Promise((done, fail) => Object.assign(new WebSocket("ws://shop.test/ws"), { onmessage: done, onerror: fail })));
      });
      expect(app.hits.map((h) => h.url)).toEqual(expect.arrayContaining(["/api/direct", "/", "/app.js", "/ws"]));
      expect(new Set(proxy.asked)).toEqual(new Set([address]));
      // With the proxy looking names up, nothing here may ask for them.
      if (more) expect([asked, lookedUp.filter((n) => n.includes("shop"))]).toEqual([[], []]);
      else expect(new Set(asked)).toEqual(new Set(["shop.test"]));
    } finally {
      await c.stop();
      await proxy.close();
    }
  });

  it("understands an answer that comes in pieces and names a host", async () => {
    const proxy = await socks(0, true);
    const c = await started(at("http://shop.test", proxy.url("socks5")), {}, { lookup: async () => [PUBLIC] });
    try {
      expect(await get(c, "http://shop.test/api/direct")).toMatchObject({ status: 200 });
    } finally {
      await c.stop();
      await proxy.close();
    }
  });

  it("keeps what comes together with its answer", async () => {
    const proxy = await listening(createServer((s) => void s.once("data", () => s.write("HTTP/1.1 200 OK\r\n\r\nfirst "))), []);
    const socket = await connectThrough({ kind: "http", host: "127.0.0.1", port: Number(new URL(proxy.url("http")).port), resolves: false }, PUBLIC, 80);
    await new Promise((r) => setTimeout(r, 50));
    expect(String(await new Promise((done) => socket.once("data", done)))).toBe("first ");
    socket.destroy();
    await proxy.close();
  });

  it("refuses an answer it can't read, and a name that is too long", async () => {
    const odd = await listening(createServer((s) => void s.once("data", () => (s.write(Buffer.from([5, 0])), s.once("data", () => s.write(Buffer.from([5, 0, 0, 9, 200, 0, 0, 0, 0, 0])))))), []);
    const to = { kind: "socks", host: "127.0.0.1", port: Number(odd.url("http").split(":")[2]), resolves: true } as const;
    await expect(connectThrough(to, "shop.test", 80)).rejects.toThrow(/its answer cannot be read/);
    await expect(connectThrough(to, "a".repeat(256), 80)).rejects.toThrow(/the name is too long/);
    await odd.close();
  });

  it("still gets only checked addresses, when names are looked up here", async () => {
    const proxy = await socks();
    const names = { "shop.test": [PUBLIC] };
    const c = await started(at("http://shop.test", proxy.url("socks5")), {}, { lookup: async (h) => names[h as "shop.test"] });
    try {
      names["shop.test"] = ["169.254.169.254"];
      expect(await get(c, "http://shop.test/api/rebound")).toMatchObject({ status: 502 });
      // An address in a redirect is judged by the same scope.
      names["shop.test"] = [PUBLIC];
      await c.inPage("Anonymous", "test", async (p) => void (await p.goto("http://shop.test/redirect?to=http://169.254.169.254/latest", { waitUntil: "load" }).catch(() => {})));
      expect(new Set(proxy.asked)).toEqual(new Set([`${PUBLIC}:80`]));
    } finally {
      await c.stop();
      await proxy.close();
    }
  });

  it("checks an address that is written out, whoever looks names up", async () => {
    const proxy = await socks();
    await expect(started(at("http://10.0.0.7", proxy.url("socks5h"), TRUSTED))).rejects.toThrow(/10\.0\.0\.7.*not on the internet/);
    const inside = await started(at("http://10.0.0.7", proxy.url("socks5"), "", false));
    try {
      expect(await get(inside, "http://10.0.0.7/api/direct")).toMatchObject({ status: 200 });
      expect(proxy.asked).toEqual(["10.0.0.7:80"]);
    } finally {
      await inside.stop();
      await proxy.close();
    }
  });

  it.each([
    ["socks5", "refuses", () => socks(2)],
    ["http", "refuses", () => http(403)],
    ["http", "is a SOCKS proxy", () => socks()],
    ["socks5", "is an HTTP proxy", () => http()],
  ])("%s: when it %s, nothing goes past it", async (scheme, _, make) => {
    const proxy = await make();
    // A target that a direct connection would reach.
    const c = await started(at(app.origin, proxy.url(scheme), "", false));
    try {
      expect(await get(c, "/api/direct")).toMatchObject({ status: 502 });
      expect(app.hits).toEqual([]);
    } finally {
      await c.stop();
      await proxy.close();
    }
  });

  it("does not start without the proxy, and sends nothing when it goes away", async () => {
    const gone = await socks();
    const url = gone.url("socks5");
    const c = await started(at(app.origin, url, "", false));
    try {
      expect(await get(c, "/api/before")).toMatchObject({ status: 200 });
      await gone.close();
      expect(await get(c, "/api/after")).toMatchObject({ status: 502 });
      expect(app.hits.map((h) => h.url)).toEqual(["/api/before"]);
    } finally {
      await c.stop();
    }
    await expect(started(at(app.origin, url, "", false))).rejects.toThrow(/the proxy 127\.0\.0\.1:\d+ cannot be reached/);
  });
});

describe("in the configuration", () => {
  it.each([
    ["socks5h without saying that the proxy checks", "socks5h://127.0.0.1:1080", "", /checksAddresses: true/],
    ["socks5 that checks", "socks5://127.0.0.1:1080", TRUSTED, /Use socks5h/],
    ["a password", "socks5://me:secret@127.0.0.1:1080", "", /without a user name/],
    ["another scheme", "https://127.0.0.1:1080", "", /use socks5:/],
    ["no port", "http://127.0.0.1", "", /use socks5:/],
    ["a wrong port", "http://127.0.0.1:99999", "", /use socks5:/],
  ])("%s is an error", (_, url, more, why) => expect(() => at("http://shop.test", url, more)).toThrow(why));
  it("takes port 80 and an IPv6 address", () => {
    expect(at("http://shop.test", "http://proxy.test:80").upstreamProxy).toEqual({ kind: "http", host: "proxy.test", port: 80, resolves: false });
    expect(at("http://shop.test", "socks5://[::1]:1080").upstreamProxy).toMatchObject({ host: "::1", port: 1080 });
  });
});
