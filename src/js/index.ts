import { Worker } from "node:worker_threads";
import type { Extracted, Script } from "./extract.js";

export { scriptKey } from "./ast.js";
export type { Call, Extracted, Operation, Position, Script } from "./extract.js";

// Tests run the source, and a worker needs the built file. `npm test` builds first.
const WORKER = new URL(import.meta.url.endsWith(".ts") ? "../../dist/js/worker.js" : "./worker.js", import.meta.url);
const MEMORY_MB = 3072;

/**
 * Extracts in a thread of its own. Large bundles take many seconds and much memory,
 * and the proxies of every State have to go on meanwhile.
 */
export function extractScripts(scripts: Script[], within = 60_000): Promise<Extracted> {
  return new Promise((done, fail) => {
    const worker = new Worker(WORKER, { workerData: { scripts, within }, resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB, maxYoungGenerationSizeMb: 256 } });
    const timer = setTimeout(() => {
      void worker.terminate();
      fail(new Error("reading the scripts took too long"));
    }, within + 15_000);
    const end = (finish: () => void) => {
      clearTimeout(timer);
      finish();
    };
    worker.once("message", (result: Extracted) => end(() => done(result)));
    // After a message or an error this changes nothing.
    worker.once("exit", (code) => end(() => fail(new Error(`reading the scripts ended early, with code ${code}`))));
    worker.once("error", (err: Error & { code?: string }) => end(() => fail(err.code === "ERR_WORKER_OUT_OF_MEMORY" ? new Error(`the scripts need more than ${MEMORY_MB} MB to read; analyze fewer at a time`) : err)));
  });
}
