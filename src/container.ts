import { existsSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { INSIDE } from "./agent.js";
import { ConfigError } from "./config.js";

export const IMAGE = "wasms-constructor-agent";

export interface ContainerOptions {
  /** The folder with the sockets. */
  agent: string;
  /** A folder of the person's that the agent may read and change. */
  work?: string | undefined;
  /** What must not be in it: the run folder, the engagement and the secrets. */
  keepOut: string[];
  /** Names of environment variables to pass on, such as the key of the model provider. */
  env: string[];
  image?: string | undefined;
  terminal: boolean;
  /** In place of the harness of the image. */
  command: string[];
}

const contains = (folder: string, path: string) => !/^\.\.(\/|$)/.test(relative(folder, path));
/** Where a path really is. One that does not exist is taken as it is written. */
const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));

/** The arguments of `docker` that start a harness with no way out but the sockets. */
export function containerArgs({ agent, work, keepOut, env, image = IMAGE, terminal, command }: ContainerOptions): string[] {
  if (work !== undefined) {
    if (!existsSync(work)) throw new ConfigError(`${work}: no such folder`);
    // It is mounted for writing. Whoever can change the engagement or read the tokens needs no other way out.
    for (const path of keepOut) if (contains(real(work), real(path))) throw new ConfigError(`the agent must not get ${work}, because ${path} is in it`);
    if (contains(real(dirname(agent)), real(work))) throw new ConfigError(`the agent must not get ${work}, because it belongs to the run`);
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
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "1024",
    // The sockets are open to their owner only.
    "--user", `${uid}:${gid}`,
    "--tmpfs", `/home/agent:${own}`, "--tmpfs", "/tmp:mode=1777",
    ...(work === undefined ? ["--tmpfs", `/work:${own}`] : ["--mount", `type=bind,src=${real(work)},dst=/work`]),
    "--mount", `type=bind,src=${real(agent)},dst=${INSIDE},readonly`,
    ...env.flatMap((name) => ["--env", name]),
    image, ...command,
  ];
}
