import { parentPort, workerData } from "node:worker_threads";
import { extract, type Script } from "./extract.js";

const { scripts, within } = workerData as { scripts: Script[]; within: number };
parentPort!.postMessage(extract(scripts, within));
