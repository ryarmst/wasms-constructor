import { readFile, stat } from "node:fs/promises";
import { LineCounter, parseDocument } from "yaml";
import * as z from "zod";
import { ConfigError } from "./config.js";

const Secret = z.strictObject({ username: z.string().optional(), password: z.string().optional(), totp: z.string().optional(), value: z.string().optional() });
export type Secret = z.output<typeof Secret>;

/** Where the values behind the handles come from. A provider may word a ConfigError for the agent to read; any other error stays unquoted. */
export interface SecretProvider {
  /** The handles it does not have. Asked once, at startup, and answered without values. */
  missing(handles: string[]): Promise<string[]>;
  /** Asked each time a value is needed. */
  get(handle: string): Promise<Secret>;
}

/** A YAML file that only its owner can read. It is read again for each value, and nothing of it is kept. */
export class FileSecrets implements SecretProvider {
  constructor(private readonly path: string) {}

  async missing(handles: string[]): Promise<string[]> {
    const all = await this.read(handles);
    return handles.filter((h) => !Object.hasOwn(all, h));
  }

  async get(handle: string): Promise<Secret> {
    const all = await this.read([handle]);
    if (!Object.hasOwn(all, handle)) throw new ConfigError(`${this.path}: no secret named ${handle}`);
    return all[handle]!;
  }

  private async read(asked: string[]): Promise<Record<string, Secret>> {
    const info = await stat(this.path).catch(() => undefined);
    if (!info) throw new ConfigError(`${this.path}: not found`);
    if (process.platform !== "win32" && info.mode & 0o077) throw new ConfigError(`${this.path}: other users can read it. Run: chmod 600 ${this.path}`);
    const lines = new LineCounter();
    const document = parseDocument(await readFile(this.path, "utf8"), { lineCounter: lines, prettyErrors: false });
    // The parser's own messages quote the line, and with it a password.
    const [wrong] = [...document.errors, ...document.warnings];
    if (wrong) throw new ConfigError(`${this.path}: not valid YAML near line ${lines.linePos(wrong.pos[0]).line}. Put quotes around values with special characters.`);
    const result = z.record(z.string(), Secret).safeParse(document.toJS() ?? {});
    if (result.success) return result.data;
    // Nor is a key named unless it was asked for: in `{ password:x }`, or in a line that lost its indent, it holds the password.
    const [key] = result.error.issues[0]!.path;
    const handle = key === undefined || asked.includes(String(key)) ? key : "an entry that was not asked for";
    throw new ConfigError(`${this.path}: ${handle === undefined ? "it needs one entry for each secret" : `${String(handle)} may hold only username, password, totp and value, each as text`}`);
  }
}

/** The secrets as one State sees them: its own, and no other. */
export class StateSecrets {
  constructor(
    private readonly state: string,
    private readonly own: readonly string[],
    private readonly provider: SecretProvider,
    private readonly log: (type: string, data: Record<string, unknown>) => void,
  ) {}

  /** `handle` may come from a recipe that a language model wrote, so it is checked here and not by the caller. */
  async get(handle: string, use: string): Promise<Secret> {
    const entry = { state: this.state, handle, use };
    if (!this.own.includes(handle)) {
      this.log("secret-refused", entry);
      throw new Error(`the secret ${handle} does not belong to ${this.state}`);
    }
    try {
      const secret = await this.provider.get(handle);
      this.log("secret", entry);
      return secret;
    } catch (err) {
      const why = err instanceof ConfigError ? err.message : "its provider failed";
      this.log("secret-failed", { ...entry, why });
      throw new Error(`the secret ${handle} could not be fetched: ${why}`);
    }
  }
}
