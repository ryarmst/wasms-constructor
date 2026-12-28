// Runs first in the container. Makes sure that there is no network, joins the harness to the constructor, and starts it.
import { spawn } from "node:child_process";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";

const SOCKET = "/run/constructor/constructor.sock";
const PORT = 4747;
const fail = (why) => {
  console.error(`fence: ${why}`);
  process.exit(1);
};

const others = Object.keys(networkInterfaces()).filter((name) => name !== "lo");
if (others.length) fail(`this container has a network (${others.join(", ")}). Start it with --network none.`);

const ask = (path) =>
  new Promise((done, failed) => {
    request({ socketPath: SOCKET, path, headers: { host: "127.0.0.1" }, timeout: 5000 }, (r) => done(r.resume().statusCode))
      .on("error", failed)
      .on("timeout", function () {
        this.destroy(new Error("no answer"));
      })
      .end();
  });
const [mcp, operator] = await Promise.all([ask("/mcp"), ask("/state")]).catch((err) => fail(`the constructor does not answer (${err.code ?? err.message}). Is it running, with "agent" in the engagement?`));
if (mcp !== 401 || operator !== 403) fail(`the constructor answered ${mcp} and ${operator} where 401 and 403 were expected`);

// Harnesses speak TCP. Here that ends at this container's own loopback, and everything goes into the one socket.
const server = createServer((client) => {
  const upstream = connect(SOCKET);
  const end = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", end).on("close", end);
  upstream.on("error", end).on("close", end);
  client.pipe(upstream).pipe(client);
});
await new Promise((done) => server.listen(PORT, "127.0.0.1", done));

const [command, ...args] = process.argv.slice(2);
if (!command) fail("no command to run");
const proxy = `http://127.0.0.1:${PORT}`;
// Only the MCP address. "localhost" can be a model on the host, which is reached through the proxy.
const local = "127.0.0.1";
const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: local, no_proxy: local } });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (err) => fail(err.message));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
