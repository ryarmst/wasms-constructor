import { connect, isIPv4, isIPv6, type Socket } from "node:net";
import ipaddr from "ipaddr.js";

/** A proxy that every connection to the application goes through, such as an SSH tunnel. */
export interface Upstream {
  kind: "http" | "socks";
  host: string;
  port: number;
  /** The proxy looks names up. Then nothing here sees the address, so the proxy has to refuse the wrong ones. */
  resolves: boolean;
}

/** Says at the start that the proxy is not there, which would otherwise look like a broken application. */
export async function isThere({ host, port }: Upstream, within = 5000): Promise<boolean> {
  const socket = connect({ host, port });
  try {
    return await new Promise((done) => {
      socket.once("connect", () => done(true)).once("error", () => done(false));
      socket.setTimeout(within, () => done(false));
    });
  } finally {
    socket.destroy();
  }
}

const WITHIN = 15_000;
const SOCKS_ERRORS = ["", "it failed", "its rules do not allow this", "the network cannot be reached", "the host cannot be reached", "the connection was refused", "the time ran out", "it does not know this command", "it does not know this kind of address"];

/** Asks an HTTP or SOCKS5 proxy for a connection. It never connects past the proxy. */
export async function connectThrough({ kind, host, port }: Upstream, to: string, toPort: number, opened: (s: Socket) => void = () => {}): Promise<Socket> {
  const socket = connect({ host, port });
  opened(socket);
  let given = Buffer.alloc(0);
  let wake = () => {};
  let failed: Error | undefined;
  const fail = (err: Error) => {
    failed ??= err;
    wake();
  };
  // Not `data`: a socket that had such a listener would lose what comes before the next one, or stay paused.
  const onReadable = () => {
    for (let d: Buffer | null; (d = socket.read() as Buffer | null); ) given = Buffer.concat([given, d]);
    wake();
  };
  const onEnd = () => fail(new Error("it closed the connection"));
  socket.on("readable", onReadable).on("error", fail).on("close", onEnd).on("end", onEnd);
  socket.setTimeout(WITHIN, () => socket.destroy(new Error("it did not answer in time")));
  /** Waits until `size` says how many bytes belong to the answer, and takes those. */
  const take = async (size: (b: Buffer) => number | undefined): Promise<Buffer> => {
    for (;;) {
      const n = size(given);
      if (n !== undefined && given.length >= n) {
        const taken = given.subarray(0, n);
        given = given.subarray(n);
        return taken;
      }
      if (failed) throw failed;
      if (given.length > 16_384) throw new Error("its answer is too long");
      await new Promise<void>((done) => (wake = done));
    }
  };
  try {
    if (kind === "http") {
      const target = `${isIPv6(to) ? `[${to}]` : to}:${toPort}`;
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      const head = await take((b) => (!"HTTP/".startsWith(b.toString("latin1", 0, 5)) ? 0 : b.includes("\r\n\r\n") ? b.indexOf("\r\n\r\n") + 4 : undefined));
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.toString("latin1"))?.[1];
      if (!status?.startsWith("2")) throw new Error(status ? `it answered ${status}` : "it is not an HTTP proxy");
    } else {
      socket.write(Buffer.from([5, 1, 0]));
      const [version, method] = await take(() => 2);
      if (version !== 5) throw new Error("it is not a SOCKS5 proxy");
      if (method !== 0) throw new Error("it asks for a password, which is not supported");
      const name = Buffer.from(to, "latin1");
      if (name.length > 255) throw new Error("the name is too long");
      const address = isIPv4(to) || isIPv6(to) ? Buffer.from([isIPv4(to) ? 1 : 4, ...ipaddr.parse(to).toByteArray()]) : Buffer.concat([Buffer.from([3, name.length]), name]);
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([toPort >> 8, toPort & 255])]));
      const answer = await take((b) => {
        if (b.length < 2 || (b[1] === 0 && b.length < 5)) return undefined;
        if (b[1] !== 0) return 2;
        const size = { 1: 4, 3: 1 + b[4]!, 4: 16 }[b[3]!];
        if (!size) throw new Error("its answer cannot be read");
        return 6 + size;
      });
      if (answer[1] !== 0) throw new Error(SOCKS_ERRORS[answer[1]!] ?? `it answered with the error ${answer[1]}`);
    }
  } catch (err) {
    socket.on("error", () => {});
    socket.destroy();
    throw new Error(`the proxy ${host}:${port}: ${(err as Error).message}`);
  }
  socket.off("readable", onReadable).off("error", fail).off("close", onEnd).off("end", onEnd);
  socket.setTimeout(0);
  if (given.length) socket.unshift(given);
  return socket;
}
