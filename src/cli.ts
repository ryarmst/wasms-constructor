#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { addressKind } from "./address.js";
import { analyze, type KnownScript } from "./analysis.js";
import { ConfigError, loadConfig, parseConfig } from "./config.js";
import { Constructor } from "./constructor.js";
import { listen } from "./http.js";
import { Leads } from "./leads.js";
import type { PersonRequest } from "./person.js";
import { isScript, readHar, typeOf } from "./recorder.js";

const USAGE = `Usage:
  wasms-constructor up <engagement.yaml> [--port 4747] [--show-browser]
  wasms-constructor requests <engagement.yaml>
  wasms-constructor analyze <capture.har> --out <folder>         finds leads in a recording, without sending anything
  wasms-constructor answer <engagement.yaml> <id> [--refuse]     the code is read from the terminal

--port must be the same for all three.`;

const folderOf = (file: string, name: string) => join(dirname(resolve(file)), "runs", name);
// What an application or the agent wrote must not move the cursor or recolour the terminal.
const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ");

function describe(r: PersonRequest): string {
  const who = r.raisedBy === "agent" ? "The agent says" : "The constructor asks";
  return `[${r.id}] ${r.kind} for ${r.state} on ${plain(r.host)}, expires ${new Date(r.expires).toLocaleTimeString()}\n  ${who}: ${plain(r.question)}${r.picture ? `\n  Picture of the page: ${r.picture}` : ""}`;
}

async function up(file: string, port: number, showBrowser: boolean) {
  const { config, secrets } = await loadConfig(file);
  for (const target of config.targets) {
    const host = new URL(target).hostname.replace(/^\[|\]$/g, "");
    if (/^[\d.]+$|:/.test(host) && addressKind(host) !== "local") throw new ConfigError(`${target}: this version works on local test applications only`);
  }
  const c = new Constructor(config, secrets, folderOf(file, config.name), {
    headless: !showBrowser,
    tell: (r) => console.log(`\n${describe(r)}\n  Answer: wasms-constructor answer ${file} ${r.id}${port === 4747 ? "" : ` --port ${port}`}\n`),
  });
  await c.start();
  const http = await listen(c, port).catch(async (err) => {
    await c.stop();
    throw err;
  });
  console.log(`${config.name}: ${config.targets.join(", ")}
Run folder: ${c.folder}

Add it to a harness with:
  claude mcp add --transport http constructor http://127.0.0.1:${http.port}/mcp --header "Authorization: Bearer ${c.tokens.agent}"

Stop with Ctrl+C. Traffic that is not saved yet is saved then.`);
  await new Promise<void>((done) => process.once("SIGINT", done).once("SIGTERM", done));
  await http.close();
  await c.stop();
  for (const s of c.recorder.save()) console.log(`Saved ${s.entries} exchanges of ${s.state}: ${s.har}`);
}

/** Leads from a HAR file of any tool. The host with the most requests counts as the application. */
async function analyzeFile(file: string, out: string) {
  const exchanges = readHar(readFileSync(file, "utf8"));
  const origins = Map.groupBy(exchanges, (e) => new URL(e.url).origin);
  const [origin] = [...origins].sort((a, b) => b[1].length - a[1].length)[0] ?? [];
  if (!origin) throw new ConfigError(`${file}: no requests in it`);
  const scripts = new Map<string, KnownScript>();
  for (const e of exchanges) if (isScript(typeOf(e)) && e.response?.body?.length) scripts.set(e.url, { url: e.url, source: e.response.body.toString("utf8"), states: [] });
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const leads = new Leads(out);
  const result = await analyze({ scripts: [...scripts.values()], exchanges, origin, isTarget: (u) => u.origin === origin, leads });
  const { added, known, ...rest } = result;
  writeFileSync(join(out, "client.json"), JSON.stringify(rest, null, 2), { mode: 0o600 });
  console.log(`${origin}: ${exchanges.length} exchanges, ${scripts.size} scripts\n${added} new leads, ${known} known: ${join(out, "leads.jsonl")}\n${rest.unresolved.length} places not worked out, and the client's routes, storage and sinks: ${join(out, "client.json")}`);
  if (!scripts.size) console.log("The recording has no script bodies. Many tools leave them out unless told to keep them.");
}

/** Reads one line without showing it, or from a pipe. */
async function readSecret(prompt: string): Promise<string> {
  const { stdin } = process;
  if (stdin.isTTY) process.stderr.write(prompt);
  const rl = createInterface({ input: stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: Boolean(stdin.isTTY) });
  const line = await new Promise<string>((done) => rl.once("line", done).once("close", () => done("")));
  rl.close();
  if (stdin.isTTY) process.stderr.write("\n");
  return line.trim();
}

async function operator(file: string, port: number, body?: unknown): Promise<unknown> {
  const { name } = parseConfig(readFileSync(file, "utf8"), file);
  const tokens = join(folderOf(file, name), "tokens.json");
  if (!existsSync(tokens)) throw new ConfigError(`${name} has not been started`);
  const { operator } = JSON.parse(readFileSync(tokens, "utf8")) as { operator: string };
  const response = await fetch(`http://127.0.0.1:${port}/requests`, { headers: { authorization: `Bearer ${operator}`, "content-type": "application/json" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) }).catch(() => {
    throw new ConfigError(`nothing answers on port ${port}; is \`wasms-constructor up\` running?`);
  });
  const result = (await response.json()) as { error?: string };
  if (!response.ok) throw new ConfigError(result.error ?? `status ${response.status}`);
  return result;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: "string", default: "4747" }, "show-browser": { type: "boolean", default: false }, refuse: { type: "boolean", default: false }, out: { type: "string" }, help: { type: "boolean", default: false } } });
  const [command, file, id] = positionals;
  const port = Number(values.port);
  if (values.help || !command || !file || !Number.isInteger(port)) {
    console.log(USAGE);
    process.exitCode = values.help ? 0 : 2;
    return;
  }
  if (command === "up") return up(file, port, values["show-browser"]!);
  if (command === "analyze" && values.out) return analyzeFile(file, values.out);
  if (command === "requests") {
    const open = (await operator(file, port)) as PersonRequest[];
    return console.log(open.length ? open.map(describe).join("\n") : "No open requests.");
  }
  if (command === "answer" && id) {
    if (values.refuse) await operator(file, port, { id, refuse: true });
    else {
      const request = ((await operator(file, port)) as PersonRequest[]).find((r) => r.id === id);
      if (!request) throw new ConfigError(`no open request ${id}`);
      console.error(describe(request));
      await operator(file, port, { id, value: await readSecret(request.kind === "code" ? "Code: " : "Press Enter when it is done. ") });
    }
    return console.log("Answered.");
  }
  console.log(USAGE);
  process.exitCode = 2;
}

main().catch((err: Error) => {
  console.error(err instanceof ConfigError || "code" in err ? err.message : err.stack);
  process.exitCode = 1;
});
