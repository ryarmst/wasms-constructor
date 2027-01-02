import { randomBytes, randomUUID } from "node:crypto";
import { Agent, createServer, type IncomingMessage, type Server } from "node:http";
import { Agent as TlsAgent } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";
import { classify, classifyMessage, isEngineIo } from "./classify.js";
import type { Dialer } from "./dialer.js";
import { bare, PAUSED, type Policy } from "./policy.js";
import type { Recorder } from "./recorder.js";
import { LENT, READ_ONLY, type StateSession } from "./state.js";

const MAX_MESSAGE = 16 * 1024 * 1024;
const LOGGED = 10_000;
/** Names a connection of the agent on its way from `talk` to `upgrade`. */
const TALK_HEADER = "x-wasms-constructor-talk";
/** How long to wait for the answer to one message before the next is sent, in milliseconds. */
const BETWEEN = 2000;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** Codes a peer may send. 1005, 1006 and 1015 only describe what happened. */
const sendable = (code: number) => (code === 1000 || (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code < 5000) ? code : 1000);

export interface Talk {
  /** Headers as the State's browser would send them. */
  headers: Record<string, string>;
  protocol?: string;
  /** Sent one after another. */
  messages: string[];
  /** How long to listen after the last one, in milliseconds. */
  listen: number;
}

export interface Heard {
  /** The protocol that the application chose, or "". Absent when there was no connection. */
  protocol?: string;
  /** What passed, in order. */
  lines: Array<{ from: "client" | "server"; text: string }>;
  /** The rule or limit that refused the connection, or the message after which nothing was sent. */
  refused?: string;
  /** Why there is no connection. */
  failed?: string;
  /** How the application closed it. */
  closed?: string;
}

/**
 * WebSockets go through here because mockttp can report messages but not refuse
 * them. Each message of the client is classified and decided like a request.
 */
export class WebSocketRelay {
  private readonly server: Server = createServer((_, response) => response.writeHead(426).end());
  private readonly clients = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, handleProtocols: (_, request) => (request as IncomingMessage & { chosen?: string }).chosen || false });
  private readonly upstreams = new Set<WebSocket>();
  /** What the agent is saying at the moment, by the id in TALK_HEADER. */
  private readonly talks = new Map<string, Heard>();
  /** The first path segment of every connection from the proxy. Nothing else can use the relay. */
  readonly token = randomBytes(24).toString("hex");

  constructor(
    private readonly secure: boolean,
    private readonly state: StateSession,
    private readonly policy: Policy,
    private readonly recorder: Recorder,
    private readonly dialer: Dialer,
    private readonly invalidCertificates: string[],
  ) {}

  async listen(): Promise<number> {
    this.server.on("upgrade", (request, socket, head) => void this.upgrade(request, socket, head).catch(() => socket.destroy()));
    await new Promise<void>((done, fail) => this.server.once("error", fail).listen(0, "127.0.0.1", done));
    return (this.server.address() as AddressInfo).port;
  }

  /** Opens a connection for the agent, says something, and closes it. It takes the same way as a page's, so the same is decided and recorded. */
  async talk(url: URL, { headers, protocol, messages, listen }: Talk): Promise<Heard> {
    const id = randomUUID();
    const heard: Heard = { lines: [] };
    this.talks.set(id, heard);
    const { port } = this.server.address() as AddressInfo;
    const client = new WebSocket(`ws://127.0.0.1:${port}/${this.token}${url.pathname}${url.search}`, protocol ? [protocol] : [], { headers: { ...headers, host: url.host, [TALK_HEADER]: id }, maxPayload: MAX_MESSAGE });
    const over = () => heard.refused !== undefined || heard.closed !== undefined || client.readyState !== WebSocket.OPEN;
    try {
      await new Promise<void>((done) => client.once("open", done).on("error", (err) => {
        if (!heard.refused) heard.failed ??= err.message;
        done();
      }));
      for (const [i, message] of messages.entries()) {
        if (over()) break;
        const passed = heard.lines.length;
        client.send(message);
        const sent = () => heard.lines.findIndex((l, at) => at >= passed && l.from === "client");
        // It may wait for a limit or for a person.
        while (!over() && sent() < 0) await pause(20);
        if (i === messages.length - 1) break;
        for (const end = Date.now() + BETWEEN; !over() && Date.now() < end && !heard.lines.slice(sent() + 1).length; ) await pause(20);
      }
      for (const end = Date.now() + listen; !over() && Date.now() < end; ) await pause(20);
      // A copy, since an answer can still arrive while the connection closes.
      return { ...heard, lines: [...heard.lines] };
    } finally {
      this.talks.delete(id);
      client.close();
    }
  }

  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const { state, policy, recorder } = this;
    const prefix = `/${this.token}`;
    if (!request.url?.startsWith(prefix)) return void socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    const id = randomUUID();
    const started = Date.now();
    const url = new URL(`${this.secure ? "wss" : "ws"}://${request.headers.host}${request.url.slice(prefix.length)}`);
    const heard = this.talks.get(String(request.headers[TALK_HEADER]));
    delete request.headers[TALK_HEADER];
    const byPerson = state.window && !heard;
    const refuse = (rule: string, target: boolean) => {
      if (heard) heard.refused = rule;
      policy.refuse({ id, call: state.call, state: state.name, method: "GET", url: url.href, rule }, target ? "target" : "other");
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    if (!policy.isTarget(url)) return refuse(`${url.host} is not in scope`, false);
    const facts = classify({ method: "GET", url, headers: request.headers, body: Buffer.alloc(0) });
    if (policy.paused || state.lent) return refuse(policy.paused ? PAUSED : LENT, true);
    const decision = await policy.permit({ state: state.name, method: "GET", url, headers: request.headers, body: Buffer.alloc(0), classified: facts, how: state.how }, !state.readOnly, byPerson);
    if (!decision.allowed) return refuse(decision.rule, true);
    const credential = state.config.signIn === "static" ? await state.staticHeader().catch((err: Error) => err) : undefined;
    const limit = credential instanceof Error ? credential.message : await policy.spend(facts, () => state.held(facts), url);
    if (limit) {
      decision.undo();
      return refuse(limit, true);
    }

    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !/^(connection|upgrade|sec-websocket-.*|proxy-.*)$/.test(name)));
    policy.identify(headers);
    if (typeof credential === "string") headers[state.config.header.toLowerCase()] = credential;
    const protocols = (request.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).filter(Boolean);
    const upstream = new WebSocket(url, protocols, { headers: headers as Record<string, string>, agent: this.agent(url), maxPayload: MAX_MESSAGE, followRedirects: false, ...(heard ? { handshakeTimeout: 20_000 } : {}) });
    this.upstreams.add(upstream);
    upstream.on("close", () => this.upstreams.delete(upstream));
    // Messages can arrive before the client side is ready.
    const early: Array<[Buffer, boolean]> = [];
    const hold = (data: Buffer, isBinary: boolean) => void early.push([data, isBinary]);
    upstream.on("message", hold);
    try {
      await new Promise<void>((done, fail) => {
        upstream.once("open", done).once("error", fail);
        upstream.once("unexpected-response", (asked, answer) => {
          policy.answered(url, answer.statusCode ?? 0, answer.headers["retry-after"]);
          upstream.on("error", () => {});
          asked.destroy();
          if (heard) heard.failed = `the application answered ${answer.statusCode}`;
          fail(new Error(`Unexpected server response: ${answer.statusCode}`));
        });
      });
    } catch (err) {
      if (heard) heard.failed ??= (err as Error).message;
      recorder.log("websocket-failed", { id, state: state.name, url: url.href, error: (err as Error).message });
      return void socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
    const list = (all: Record<string, unknown>) => Object.entries(all).flatMap(([name, value]) => (value === undefined ? [] : [value].flat().map((v) => ({ name, value: String(v) }))));
    const answered = { upgrade: "websocket", connection: "Upgrade", ...(upstream.protocol ? { "sec-websocket-protocol": upstream.protocol } : {}) };
    recorder.socketOpened({ id, state: state.name, by: heard ? "agent" : byPerson ? "person" : "page", how: state.how, started, method: "GET", url: url.href, requestHeaders: list({ ...headers, upgrade: "websocket", connection: "Upgrade", "sec-websocket-protocol": request.headers["sec-websocket-protocol"] }), response: { status: 101, statusText: "Switching Protocols", headers: list(answered), ended: Date.now() } });
    recorder.log("websocket", { id, state: state.name, url: url.href, rule: decision.rule, protocol: upstream.protocol, how: state.how });

    if (heard) heard.protocol = upstream.protocol;
    (request as IncomingMessage & { chosen?: string }).chosen = upstream.protocol;
    this.clients.handleUpgrade(request, socket, head, (client) => {
      const record = (from: "client" | "server", data: Buffer, isBinary: boolean, rule?: string) => {
        recorder.socketMessage(id, from, data, isBinary);
        heard?.lines.push({ from, text: isBinary ? `[${data.length} bytes of binary data]` : data.toString("utf8").slice(0, LOGGED) });
        recorder.log("websocket-message", { id, state: state.name, from, size: data.length, ...(isBinary ? { base64: data.subarray(0, LOGGED).toString("base64") } : { text: data.toString("utf8").slice(0, LOGGED) }), ...(rule ? { rule } : {}) });
      };
      const down = (data: Buffer, isBinary: boolean) => {
        record("server", data, isBinary);
        if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
      };
      upstream.off("message", hold);
      for (const [data, isBinary] of early) down(data, isBinary);
      upstream.on("message", (data, isBinary) => down(data as Buffer, isBinary));

      // One at a time, so that waiting for a limit does not change the order.
      let turn = Promise.resolve();
      client.on("message", (raw, isBinary) => {
        const data = raw as Buffer;
        turn = turn.then(async () => {
          // What the agent says next may build on what was refused.
          if (heard?.refused) return;
          const message = classifyMessage(data, isBinary, isEngineIo(url));
          const d = state.readOnly && !message.kinds.has("read") ? { allowed: false as const, rule: READ_ONLY } : policy.paused || state.lent ? { allowed: false as const, rule: policy.paused ? PAUSED : LENT } : await policy.permit({ state: state.name, method: "MESSAGE", url, headers: {}, body: data, classified: message, how: state.how }, !state.readOnly, byPerson);
          const why = d.allowed ? await policy.spend(message, () => state.held(message), url) : d.rule;
          if (why && d.allowed) d.undo();
          if (why && heard) heard.refused = why;
          if (why) return policy.refuse({ id: randomUUID(), call: state.call, state: state.name, method: "MESSAGE", url: url.href, rule: why }, "target");
          record("client", data, isBinary, d.rule);
          if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
        });
      });
      client.on("close", (code, reason) => void turn.then(() => upstream.close(sendable(code), reason)));
      upstream.on("close", (code, reason) => {
        recorder.socketClosed(id);
        if (heard) heard.closed = `${code} ${reason}`.trim();
        client.close(sendable(code), reason);
      });
      client.on("error", () => upstream.terminate());
      upstream.on("error", () => client.terminate());
      if (upstream.readyState !== WebSocket.OPEN) {
        recorder.socketClosed(id);
        client.close();
      }
    });
  }

  /** Connects through the dialer, with TLS on top when the page asked for wss. */
  private agent(url: URL): Agent {
    const { dialer, secure, invalidCertificates } = this;
    const host = bare(url.hostname);
    const port = Number(url.port || (secure ? 443 : 80));
    const agent = secure ? new TlsAgent() : new Agent();
    agent.createConnection = ((_: unknown, done: (err: Error | null, socket?: Duplex) => void) => {
      dialer.dial(host, port).then((socket: Socket) => {
        if (!secure) return done(null, socket);
        const tls = tlsConnect({ socket, servername: /[a-z]/i.test(host) && !host.includes(":") ? host : undefined, rejectUnauthorized: !invalidCertificates.includes(host) });
        tls.once("secureConnect", () => done(null, tls)).once("error", done);
      }, done);
      return undefined;
    }) as unknown as typeof agent.createConnection;
    return agent;
  }

  async close() {
    for (const u of this.upstreams) u.terminate();
    for (const c of this.clients.clients) c.terminate();
    this.server.closeAllConnections();
    await new Promise<void>((done) => this.server.close(() => done()));
  }
}
