import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Constructor } from "./constructor.js";
import { createServer } from "./server.js";

const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

function holds(request: IncomingMessage, token: string): boolean {
  const given = Buffer.from(request.headers.authorization ?? "");
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const json = (response: ServerResponse, status: number, value: unknown) => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request) if ((text += chunk).length > 10_000) throw new Error("too large");
  return JSON.parse(text);
}

/**
 * /mcp for the agent, and /requests for the person's terminal. Each has its own token.
 * No browser is a client yet, so a request with an Origin comes from a page and is refused.
 */
export async function listen(c: Constructor, port: number): Promise<{ port: number; close: () => Promise<void> }> {
  const mcp = toNodeHandler(createMcpHandler(() => createServer(c)));
  const server: Server = createHttpServer((request, response) => {
    void (async () => {
      if (!LOCAL.test(request.headers.host ?? "") || request.headers.origin) return json(response, 403, { error: "local clients only" });
      const path = request.url?.split("?")[0];
      if (path === "/mcp") return holds(request, c.tokens.agent) ? await mcp(request, response) : json(response, 401, { error: "the agent token is needed" });
      if (path !== "/requests") return json(response, 404, { error: "not found" });
      if (!holds(request, c.tokens.operator)) return json(response, 401, { error: "the operator token is needed" });
      if (request.method === "GET") return json(response, 200, c.people.open);
      if (request.method !== "POST") return json(response, 405, { error: "GET or POST" });
      const { id, value, refuse } = await readJson(request);
      const problem = c.people.answer(String(id), refuse === true ? undefined : String(value ?? ""));
      return problem ? json(response, 409, { error: problem }) : json(response, 200, { ok: true });
    })().catch(() => (response.headersSent ? response.destroy() : json(response, 400, { error: "bad request" })));
  });
  await new Promise<void>((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
