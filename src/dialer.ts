import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, type Server } from "node:http";
import { connect, isIP, type AddressInfo, type Socket } from "node:net";
import { addressKind } from "./address.js";
import { connectThrough, type Upstream } from "./upstream.js";

export type Lookup = (host: string) => Promise<string[]>;
/** local: a host that has to have a local address. external: one that has to have a public address. */
export type Reach = "local" | "external" | "refuse";

export const systemLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

export class DialError extends Error {}

/**
 * Opens every outgoing connection. It resolves a host, checks the address, and
 * connects to that same address, so the name cannot change its meaning in between.
 *
 * A name must not lead somewhere else than the engagement says: one that should be
 * on the internet not into this network, and one in this network not out of it.
 *
 * With a proxy, the checked address goes to the proxy and not the name. Only a proxy that is said to
 * check addresses itself gets names. When the proxy fails, so does the connection.
 */
export class Dialer {
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private readonly token = randomBytes(24).toString("hex");

  constructor(
    private readonly reach: (host: string, port: number) => Reach,
    private readonly onRefuse: (host: string, port: number, why: string) => void = () => {},
    private readonly lookup: Lookup = systemLookup,
    private readonly through?: Upstream,
  ) {}

  async dial(host: string, port: number): Promise<Socket> {
    const refuse = (why: string) => {
      this.onRefuse(host, port, why);
      return new DialError(`${host}:${port}: ${why}`);
    };
    const reach = this.reach(host, port);
    if (reach === "refuse") throw refuse("not in scope");
    if (this.through?.resolves && !isIP(host)) return this.viaProxy(this.through, host, host, port);
    const addresses = isIP(host) ? [host] : await this.lookup(host).catch(() => []);
    if (!addresses.length) throw new DialError(`${host}: no address found`);
    const wanted = reach === "external" ? "public" : "local";
    const address = addresses.find((a) => addressKind(a) === wanted);
    if (!address) throw refuse(`${addresses[0]} is not a ${wanted} address`);
    if (this.through) return this.viaProxy(this.through, host, address, port);
    return new Promise((done, fail) => {
      const socket = connect({ host: address, port });
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      socket.setTimeout(15_000, () => socket.destroy(new Error("timed out while connecting")));
      socket.once("connect", () => {
        socket.setTimeout(0);
        socket.off("error", fail);
        done(socket);
      });
      socket.once("error", fail);
    });
  }

  private async viaProxy(proxy: Upstream, host: string, to: string, port: number): Promise<Socket> {
    try {
      return await connectThrough(proxy, to, port, (socket) => {
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
      });
    } catch (err) {
      this.onRefuse(host, port, (err as Error).message);
      throw err;
    }
  }

  /** Listens as a CONNECT proxy, for mockttp to send its connections through. Returns the proxy URL. */
  async listen(): Promise<string> {
    const expected = Buffer.from(`Basic ${Buffer.from(`dialer:${this.token}`).toString("base64")}`);
    const server = createServer((_, response) => response.writeHead(405).end());
    server.on("connect", (request, client: Socket, head) => {
      client.on("error", () => client.destroy());
      const given = Buffer.from(request.headers["proxy-authorization"] ?? "");
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return void client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      const target = /^\[?([^\]]+?)\]?:(\d+)$/.exec(request.url ?? "");
      if (!target) return void client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      this.dial(target[1]!, Number(target[2])).then(
        (upstream) => {
          if (client.destroyed) return void upstream.destroy();
          upstream.on("error", () => client.destroy());
          client.on("close", () => upstream.destroy());
          upstream.on("close", () => client.destroy());
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        },
        (err) => void client.end(err instanceof DialError ? "HTTP/1.1 403 Forbidden\r\n\r\n" : "HTTP/1.1 502 Bad Gateway\r\n\r\n"),
      );
    });
    await new Promise<void>((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
    this.server = server;
    return `http://dialer:${this.token}@127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async close() {
    for (const s of this.sockets) s.destroy();
    this.server?.closeAllConnections();
    await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
  }
}
