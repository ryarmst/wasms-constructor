import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";

/**
 * Asks for a password in front of mockttp, which has none. Other programs on this
 * machine can reach the port but cannot use a State's session through it.
 */
export class Gate {
  private server?: Server;
  private readonly password = randomBytes(24).toString("hex");
  private readonly secret = randomBytes(24).toString("hex");
  private readonly sockets = new Set<Socket>();
  /** mockttp turns this into a tag on each request that came through here. */
  private readonly forward = `Basic ${Buffer.from(`metadata:${JSON.stringify({ tags: [this.secret] })}`).toString("base64")}`;

  get tag() {
    return `socket-metadata:${this.secret}`;
  }

  get access() {
    return { server: `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`, username: "state", password: this.password };
  }

  async listen(port: number) {
    const expected = `Basic ${Buffer.from(`state:${this.password}`).toString("base64")}`;
    const known = (r: IncomingMessage) => r.headers["proxy-authorization"] === expected;
    const ask = { "Proxy-Authenticate": 'Basic realm="wasms-constructor"' };
    const server = createServer((request, response) => {
      if (!known(request)) {
        request.resume();
        return void response.writeHead(407, ask).end();
      }
      const headers = request.rawHeaders.slice();
      for (let i = 0; i < headers.length; i += 2) if (headers[i]!.toLowerCase() === "proxy-authorization") headers[i + 1] = this.forward;
      const upstream = httpRequest({ host: "127.0.0.1", port, method: request.method, path: request.url, headers, setHost: false }, (r) => {
        response.writeHead(r.statusCode!, r.statusMessage, r.rawHeaders);
        r.on("error", () => response.destroy()).pipe(response);
      });
      upstream.on("error", () => response.destroy());
      response.on("close", () => upstream.destroy());
      request.pipe(upstream);
    });
    server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    server.on("connect", (request, client: Socket, head) => {
      client.on("error", () => client.destroy());
      if (!known(request)) return void client.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${ask["Proxy-Authenticate"]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      const upstream = connect(port, "127.0.0.1", () => {
        upstream.write(`CONNECT ${request.url} HTTP/1.1\r\nHost: ${request.url}\r\nProxy-Authorization: ${this.forward}\r\n\r\n`);
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
    await new Promise<void>((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
    this.server = server;
  }

  async close() {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
  }
}
