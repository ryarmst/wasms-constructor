#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { agentFolder, openForAgent } from "./agent.js";
import { analyze, type KnownScript } from "./analysis.js";
import type { Approval } from "./approvals.js";
import { ConfigError, PROTECTIONS, type Protection, loadConfig, parseConfig, withRule } from "./config.js";
import { Constructor } from "./constructor.js";
import { containerArgs, IMAGE, keptOut } from "./container.js";
import { listen } from "./http.js";
import { Leads } from "./leads.js";
import { exclusionsOf } from "./model.js";
import type { snapshot } from "./operator.js";
import type { PersonRequest } from "./person.js";
import { isScript, readHar, typeOf } from "./recorder.js";
import { FileSecrets } from "./secrets.js";

const USAGE = `Usage:
  wasms-constructor up <engagement.yaml> [--port 4747] [--show-browser] [--model <folder> [--engagement <name>]] [--wasms <store>]
  wasms-constructor agent <engagement.yaml> [--work <folder>] [--env <NAME>]... [--image <name>] [-- <command>...]
  wasms-constructor requests <engagement.yaml>                   what waits for a person
  wasms-constructor analyze <capture.har> --out <folder>         finds leads in a recording, without sending anything
  wasms-constructor answer <engagement.yaml> <id> [--refuse]     the code is read from the terminal
  wasms-constructor approve <engagement.yaml> <id> [--for-run | --always | --refuse]
  wasms-constructor protections <engagement.yaml> [on | off] [<name>...]   shows them, or turns all or the named ones on or off

A State with "signIn: person", or one that a person takes over on the web page, opens a browser window on this machine's display.
agent starts a harness in a container without a network, from which only the MCP servers and the hosts under "agent" can be reached.
--wasms lets that agent read a WASMS store. --work gives it a folder of yours, --env passes on a variable such as an API key.
--port must be the same for up, requests, answer, approve and protections.
up --unprotected starts with all protections off, for a test system where nothing can be lost. The scope still holds.
--model takes what a WASMS application folder leaves out, and never adds to the scope.
With - in place of the file, up reads the engagement from standard input and keeps its runs in the current folder.
agent, requests, answer, approve and protections also take that run folder, runs/<name>, in place of the file.
--run-dir uses another run folder. With --json, up prints one line of JSON when it is ready, and everything else to standard error.`;

const folderOf = (file: string, name: string) => join(dirname(resolve(file)), "runs", name);
// What an application or the agent wrote must not move the cursor or recolour the terminal.
const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ");

function describe(r: PersonRequest): string {
  const who = r.raisedBy === "agent" ? "The agent says" : "The constructor asks";
  return `[${r.id}] ${r.kind} for ${r.state} on ${plain(r.host)}, expires ${new Date(r.expires).toLocaleTimeString()}\n  ${who}: ${plain(r.question)}${r.picture ? `\n  Picture of the page: ${r.picture}` : ""}`;
}

interface UpOptions {
  port: number;
  showBrowser: boolean;
  json: boolean;
  runDir?: string | undefined;
  model?: string | undefined;
  engagement?: string | undefined;
  wasms?: string | undefined;
  unprotected: boolean;
}

function describeApproval(a: Pick<Approval, "id" | "state" | "method" | "url" | "rule" | "operations" | "headers" | "body" | "hidden" | "always">): string {
  return `[${a.id}] ${a.state} wants to send ${a.method} ${plain(a.url)}${a.operations.length ? ` (${plain(a.operations.join(", "))})` : ""}\n  Held back by: ${plain(a.rule)}${a.headers.length ? `\n  Headers: ${plain(a.headers.join(", "))}` : ""}${a.body ? `\n  Body: ${plain(a.body)}` : ""}${a.hidden ? `\n  ${a.hidden} more bytes are not shown` : ""}${a.always ? `\n  --always adds this rule, for every State, query and body: ${plain(JSON.stringify(a.always.match))}` : ""}`;
}

async function up(file: string, { port, showBrowser, json, runDir, model, engagement, wasms, unprotected }: UpOptions) {
  const say = json ? console.error : console.log;
  const config = await loadConfig(file);
  const secrets = new FileSecrets(resolve(dirname(file), config.secretsFile));
  const targets = config.scope.targets.map((t) => t.origin);
  const left = model ? exclusionsOf(model, engagement) : undefined;
  if (left) say(`${left.exclusions.length} exclusions from ${model}${left.engagement ? `, Engagement ${plain(left.engagement)}` : ", which has no Engagement"}${left.notes.map((b) => `\n  ${plain(b)}`).join("")}\n`);
  const folder = runDir ? resolve(runDir) : folderOf(file, config.name);
  const name = file === "-" || runDir ? folder : file;
  const suffix = port === 4747 ? "" : ` --port ${port}`;
  const c = new Constructor(config, secrets, folder, {
    headless: !showBrowser,
    exclusions: left?.exclusions ?? [],
    tell: (r) => say(`\n${describe(r)}\n  Answer: wasms-constructor answer ${name} ${r.id}${suffix}\n`),
    tellApproval: (a) => c.policy.approvals.watchers || say(`\n${a.state}: ${a.method} ${plain(a.url.slice(0, 200))} waits for approval (${plain(a.rule)})\n  Look: wasms-constructor requests ${name}${suffix}\n`),
  });
  if (unprotected) c.policy.protect({ approvals: false, signOut: false, readOnlyCrawl: false });
  await c.start();
  let stop!: () => void;
  const stopped = new Promise<void>((done) => (stop = done));
  const http = await listen(c, port, { stop, ...(file === "-" ? {} : { keepRule: (rule) => writeFileSync(file, withRule(readFileSync(file, "utf8"), rule, file)) }) }).catch(async (err) => {
    await c.stop();
    throw err;
  });
  const agent = config.agent || wasms !== undefined ? await openForAgent(c, { store: wasms, keepOut: [...(file === "-" ? [] : [file]), resolve(dirname(file), config.secretsFile), ...(model ? [model] : [])] }).catch(async (err) => {
    await http.close();
    await c.stop();
    throw err;
  }) : undefined;
  // Before the text that offers Ctrl+C, or an early one would end the process without saving.
  process.once("SIGINT", stop).once("SIGTERM", stop);
  if (json) console.log(JSON.stringify({ ready: true, name: config.name, port: http.port, folder: c.folder, ...(agent ? { agent: agent.folder } : {}), tokens: join(c.folder, "tokens.json"), scope: c.policy.scope.hash }));
  else say(`${config.name}: ${targets.join(", ")}
Run folder: ${c.folder}

Watch, approve and answer here. Keep this address from the agent:
  http://127.0.0.1:${http.port}/#token=${c.tokens.operator}

Add it to a harness with:
  claude mcp add --transport http constructor http://127.0.0.1:${http.port}/mcp --header "Authorization: Bearer ${c.tokens.agent}"
${agent ? `\nOr start one in the container, where it cannot go around the rules:\n  wasms-constructor agent ${name}\n` : ""}
${Object.entries(c.policy.protections).some(([, on]) => !on) ? `\nProtections that are off: ${Object.entries(c.policy.protections).filter(([, on]) => !on).map(([n]) => n).join(", ")}\n` : ""}
Stop with Ctrl+C. Traffic that is not saved yet is saved then.`);
  await stopped;
  await agent?.close();
  await http.close();
  await c.stop();
  for (const s of c.recorder.save()) say(`Saved ${s.entries} exchanges of ${s.state}: ${s.har}`);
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

/** Starts a harness in the container, and ends as it does. */
async function agent(file: string, { runDir, ...options }: { runDir?: string | undefined; work?: string | undefined; env: string[]; image?: string | undefined; command: string[] }) {
  const folder = resolve(runDir ?? folderIn(file));
  const sockets = agentFolder(folder);
  if (!existsSync(join(sockets, "constructor.sock"))) throw new ConfigError(`${folder}: nothing is open for an agent here. Start it with \`wasms-constructor up\`, and with "agent" in the engagement.`);
  const args = containerArgs({ ...options, agent: sockets, keepOut: [file, ...keptOut(folder)], terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY) });
  const image = options.image ?? IMAGE;
  const found = spawnSync("docker", ["image", "inspect", image], { encoding: "utf8" });
  if (found.error) throw new ConfigError("docker could not be started");
  if (found.status) throw new ConfigError(/no such image/i.test(found.stderr) ? `there is no image ${image}.${options.image ? "" : ` Build it with: docker build -t ${IMAGE} ${fileURLToPath(new URL("../container", import.meta.url))}`}` : found.stderr.trim());
  const child = spawn("docker", args, { stdio: "inherit" });
  // Docker passes them on to the container.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise<number>((done, fail) => child.on("exit", (code) => done(code ?? 1)).on("error", () => fail(new ConfigError("docker could not be started"))));
}

const folderIn = (file: string) => (statSync(file).isDirectory() ? file : folderOf(file, parseConfig(readFileSync(file, "utf8"), file).name));

async function operator(file: string, port: number, path: string, body?: unknown): Promise<unknown> {
  const folder = folderIn(file);
  const tokens = join(folder, "tokens.json");
  if (!existsSync(tokens)) throw new ConfigError(`${folder}: no run was started here`);
  const { operator } = JSON.parse(readFileSync(tokens, "utf8")) as { operator: string };
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${operator}`, "content-type": "application/json" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) }).catch(() => {
    throw new ConfigError(`nothing answers on port ${port}; is \`wasms-constructor up\` running?`);
  });
  const result = (await response.json()) as { error?: string };
  if (!response.ok) throw new ConfigError(result.error ?? `status ${response.status}`);
  return result;
}

async function main() {
  // What comes after -- belongs to the harness, options and all.
  const given = process.argv.slice(2);
  const end = given.includes("--") ? given.indexOf("--") : given.length;
  const { values, positionals } = parseArgs({ args: given.slice(0, end), allowPositionals: true, options: { wasms: { type: "string" }, work: { type: "string" }, env: { type: "string", multiple: true, default: [] }, image: { type: "string" }, port: { type: "string", default: "4747" }, "show-browser": { type: "boolean", default: false }, refuse: { type: "boolean", default: false }, out: { type: "string" }, model: { type: "string" }, engagement: { type: "string" }, json: { type: "boolean", default: false }, "run-dir": { type: "string" }, "for-run": { type: "boolean", default: false }, always: { type: "boolean", default: false }, unprotected: { type: "boolean", default: false }, help: { type: "boolean", default: false } } });
  const [command, file, id] = positionals;
  const port = Number(values.port);
  if (values.help || !command || !file || !Number.isInteger(port)) {
    console.log(USAGE);
    process.exitCode = values.help ? 0 : 2;
    return;
  }
  if (command === "up") return up(file, { port, showBrowser: values["show-browser"]!, json: values.json!, runDir: values["run-dir"], model: values.model, engagement: values.engagement, wasms: values.wasms, unprotected: values.unprotected! });
  if (command === "agent") return agent(file, { runDir: values["run-dir"], work: values.work, env: values.env!, image: values.image, command: given.slice(end + 1) });
  if (command === "analyze" && values.out) return analyzeFile(file, values.out);
  if (command === "requests") {
    const people = (await operator(file, port, "/requests")) as PersonRequest[];
    const { approvals, hosts, paused } = (await operator(file, port, "/state")) as ReturnType<typeof snapshot>;
    const open = [...people.map(describe), ...approvals.filter((a) => a.status === "open").map(describeApproval), ...hosts.map((h) => `Pages want files from ${plain(h.host)}. Decide on the web page, or add it to scope.assets.`)];
    return console.log(`${paused ? "The run is paused.\n" : ""}${open.length ? open.join("\n") : "No open requests."}`);
  }
  if (command === "approve" && id) {
    const choice = values.refuse ? "refuse" : values.always ? "always" : values["for-run"] ? "run" : "once";
    await operator(file, port, "/approvals", { ids: [id], choice });
    return console.log(choice === "refuse" ? "Refused." : "Approved.");
  }
  if (command === "protections") {
    const names = Object.keys(PROTECTIONS) as Protection[];
    const chosen = positionals.slice(3);
    const wrong = chosen.find((n) => !names.includes(n as Protection)) ?? (id && !["on", "off"].includes(id) ? id : undefined);
    if (wrong) throw new ConfigError(`${wrong}: use on or off, and then ${names.join(", ")} or nothing for all of them`);
    const { state } = id ? ((await operator(file, port, "/protections", Object.fromEntries((chosen.length ? chosen : names).map((n) => [n, id === "on"])))) as { state: ReturnType<typeof snapshot> }) : { state: (await operator(file, port, "/state")) as ReturnType<typeof snapshot> };
    return console.log(names.map((n) => `${n.padEnd(14)} ${state.protections[n] ? "on " : "off"}  ${PROTECTIONS[n]}`).join("\n"));
  }
  if (command === "answer" && id) {
    if (values.refuse) await operator(file, port, "/requests", { id, refuse: true });
    else {
      const request = ((await operator(file, port, "/requests")) as PersonRequest[]).find((r) => r.id === id);
      if (!request) throw new ConfigError(`no open request ${id}`);
      console.error(describe(request));
      await operator(file, port, "/requests", { id, value: await readSecret(request.kind === "code" ? "Code: " : "Press Enter when it is done. ") });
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
