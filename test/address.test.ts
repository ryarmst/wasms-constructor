import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { addressKind } from "../src/address.js";
import { loadConfig, parseConfig } from "../src/config.js";
import { FileSecrets } from "../src/secrets.js";
import { totp } from "../src/totp.js";

it.each([
  ["127.0.0.1", "local"], ["10.1.2.3", "local"], ["192.168.0.1", "local"], ["::1", "local"], ["fd12::1", "local"], ["::ffff:127.0.0.1", "local"],
  ["93.184.215.14", "public"], ["2606:2800:21f:cb07::1", "public"],
  ["169.254.169.254", "forbidden"], ["::ffff:169.254.169.254", "forbidden"], ["::ffff:a9fe:a9fe", "forbidden"], ["fd00:ec2::254", "forbidden"], ["100.100.100.200", "forbidden"],
  ["0.0.0.0", "forbidden"], ["::", "forbidden"], ["224.0.0.1", "forbidden"], ["64:ff9b::a9fe:a9fe", "forbidden"], ["fe80::1", "forbidden"], ["nonsense", "forbidden"],
])("%s is %s", (address, kind) => expect(addressKind(address)).toBe(kind));

it("gives the codes of RFC 6238", () => {
  const seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  expect([totp(seed, 59_000), totp(seed, 1111111109_000), totp(seed, 20000000000_000)]).toEqual(["287082", "081804", "353130"]);
});

it("explains what is wrong with a configuration", () => {
  expect(() => parseConfig('name: a\nscope: { targets: [{ origin: "http://x/path" }] }\nstates: [{ name: A, signIn: form }]')).toThrow(/targets\.0\.origin: use an origin[\s\S]*need a secret/);
  expect(() => parseConfig('name: a\nscope: { targets: [{ origin: "http://x" }] }\nstates: [{ name: A }]\nruls: []')).toThrow(/ruls/);
});

it("wants the secrets file to be private", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wasms-constructor-"));
  writeFileSync(join(dir, "e.yaml"), 'name: a\nscope: { targets: [{ origin: "http://x" }] }\nstates: [{ name: A, signIn: form, secret: s/a }]');
  writeFileSync(join(dir, "secrets.yaml"), "s/a: { username: a, password: b }", { mode: 0o644 });
  expect((await loadConfig(join(dir, "e.yaml"))).states[0]!.secret).toBe("s/a");
  await expect(new FileSecrets(join(dir, "secrets.yaml")).missing(["s/a"])).rejects.toThrow(/chmod 600/);
});
