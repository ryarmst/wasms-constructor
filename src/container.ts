import { existsSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { INSIDE, keepOutFile } from "./agent.js";
import { ConfigError } from "./config.js";

export const IMAGE = "wasms-constructor-agent";

export interface ContainerOptions {
  /** The folder with the sockets. */
  agent: string;
  /** A folder of the person's that the agent may read and change. */
  work?: string | undefined;
  /** What it must not lead to, such as the run folder and the engagement. */
  keepOut: string[];
  /** Names of environment variables to pass on, such as the key of the model provider. */
  env: string[];
  image?: string | undefined;
  terminal: boolean;
  /** In place of the harness of the image. */
  command: string[];
}

const contains = (folder: string, path: string) => !/^\.\.(\/|$)/.test(relative(folder, path));

/** Every place that a path goes through, links and all, and last the one where it ends. Nothing has to exist there yet. */
function places(path: string): string[] {
  const seen = ["/"];
  const left = resolve(path).split("/").filter(Boolean);
  let at = "/";
  for (let links = 0; left.length; ) {
    const next = join(at, left.shift()!);
    seen.push(next);
    let to: string | undefined;
    try {
      to = readlinkSync(next);
    } catch {
      // It is no link, or it does not exist.
    }
    if (to === undefined) at = next;
    else {
      if (++links > 40) throw new ConfigError(`${path}: too many links`);
      if (isAbsolute(to)) at = "/";
      left.unshift(...to.split("/").filter(Boolean));
    }
  }
  return [...seen, at];
}

/** What `up` said that an agent must not get to change. */
export const keptOut = (runFolder: string) => JSON.parse(readFileSync(keepOutFile(runFolder), "utf8")) as string[];

/** The arguments of `docker` that start a harness with no way out but the sockets. */
export function containerArgs({ agent, work, keepOut, env, image = IMAGE, terminal, command }: ContainerOptions): string[] {
  if (work !== undefined) {
    if (!existsSync(work) || !statSync(work).isDirectory()) throw new ConfigError(`${work}: no such folder`);
    // It is mounted for writing. Whoever can change the engagement or read the tokens needs no other way out.
    const folder = realpathSync(work);
    for (const path of [dirname(agent), ...keepOut]) {
      const on = places(path);
      // A link on the way counts too, since the agent could make it lead elsewhere.
      if (on.some((p) => contains(folder, p))) throw new ConfigError(`the agent must not get ${work}, because ${path} is in it`);
      if (contains(on.at(-1)!, folder)) throw new ConfigError(`the agent must not get ${work}, because it is in ${path}`);
    }
  }
  for (const name of env) if (!/^\w+$/.test(name)) throw new ConfigError(`${name}: --env takes the name of a variable, whose value comes from your environment`);
  for (const path of [agent, work ?? ""]) if (/[,"\n]/.test(path)) throw new ConfigError(`${path}: Docker cannot mount a path with a comma or a quote`);
  const { uid, gid } = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
  const own = `uid=${uid},gid=${gid},mode=0700`;
  return [
    "run", "--rm", "--init", "--interactive", ...(terminal ? ["--tty"] : []),
    "--network", "none",
    // A missing image is built here, and never taken from a registry under the same name.
    "--pull", "never",
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "1024", "--memory", "4g",
    // The sockets are open to their owner only.
    "--user", `${uid}:${gid}`,
    "--tmpfs", `/home/agent:${own},size=512m`, "--tmpfs", "/tmp:mode=1777,size=512m",
    ...(work === undefined ? ["--tmpfs", `/work:${own},size=1g`] : ["--mount", `type=bind,src=${realpathSync(work)},dst=/work`]),
    "--mount", `type=bind,src=${resolve(agent)},dst=${INSIDE},readonly`,
    ...env.flatMap((name) => ["--env", name]),
    image, ...command,
  ];
}
