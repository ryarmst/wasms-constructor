// What is kept: HAR files, and files that no page has to ask for again.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StaticCache } from "../src/cache.js";
import { Recorder } from "../src/recorder.js";

const record = (r: Recorder, id: string, state: string, size: number) => {
  r.begin({ id, state, by: "page", how: "page", started: Number(id), method: "GET", url: `http://app.test/${id}`, requestHeaders: [] });
  r.end(id, { status: 200, statusText: "OK", headers: [{ name: "content-type", value: "text/html" }], body: Buffer.alloc(size, "a"), ended: 1 });
};

describe("a save", () => {
  it("goes on in another file when one would get too long to read", () => {
    const r = new Recorder(mkdtempSync(join(tmpdir(), "recorder-")), 1000);
    for (let i = 1; i <= 5; i++) record(r, String(i), i === 5 ? "Bob" : "Alice", 400);
    expect(r.save().map((s) => [s.har.split("/").at(-1), s.entries])).toEqual([["001-alice.har", 2], ["002-alice.har", 2], ["002-bob.har", 1]]);
    expect(r.exchanges().map((e) => `${e.state} ${e.url}`).sort()).toEqual(["Alice http://app.test/1", "Alice http://app.test/2", "Alice http://app.test/3", "Alice http://app.test/4", "Bob http://app.test/5"]);
    expect(r.save()).toEqual([]);
  });

  it("counts the addresses and the answers of each file", () => {
    const r = new Recorder(mkdtempSync(join(tmpdir(), "recorder-")));
    for (const [id, status] of [["1", 200], ["2", 404], ["3", 200]] as const) {
      r.begin({ id, state: "Alice", by: "page", how: "page", started: Number(id), method: "GET", url: `http://app.test/${id === "3" ? "1?again" : id}`, requestHeaders: [] });
      r.end(id, { status, statusText: "", headers: [], body: Buffer.alloc(0), ended: 1 });
    }
    expect(r.save()).toMatchObject([{ state: "Alice", entries: 3, addresses: 2, statuses: [[200, 2], [404, 1]] }]);
  });

  it("loses nothing when a file cannot be written", () => {
    const folder = mkdtempSync(join(tmpdir(), "recorder-"));
    const r = new Recorder(folder);
    record(r, "1", "Alice", 10);
    record(r, "2", "Bob", 10);
    // Something stands where the second file has to go.
    mkdirSync(join(folder, "001-bob.har.part"));
    expect(() => r.save()).toThrow();
    expect([r.unsaved("Alice").finished, r.unsaved("Bob").finished]).toEqual([0, 1]);
    rmSync(join(folder, "001-bob.har.part"), { recursive: true });
    expect(r.save().map((s) => [s.state, s.entries])).toEqual([["Bob", 1]]);
    expect(readdirSync(folder).filter((f) => /har/.test(f))).toEqual(["001-alice.har", "002-bob.har"]);
  });
});

describe("the cache", () => {
  it.each([
    ["a script that says it is the same for everyone", "/loader.php?ver=1", { "content-type": "application/javascript; charset=UTF-8", "cache-control": "public, must-revalidate" }, true],
    ["a script without a word about it", "/loader.php?ver=1", { "content-type": "application/javascript" }, false],
    ["one that is over at once", "/loader.php?ver=1", { "content-type": "application/javascript", "cache-control": "public, max-age=0" }, false],
    ["data that says so", "/data.php", { "content-type": "application/json", "cache-control": "public" }, false],
    ["a file by its name", "/a.js", { "content-type": "application/javascript" }, true],
  ])("%s", (_, path, headers, kept) => {
    const cache = new StaticCache();
    const url = new URL(path, "http://app.test");
    cache.put("k", url, 200, headers, Buffer.from("x"));
    expect(Boolean(cache.get("k"))).toBe(kept);
  });
});
