import ipaddr from "ipaddr.js";

/**
 * What an address is, for deciding whether to connect to it.
 * `local`: loopback and private networks. `public`: ordinary internet addresses.
 * `forbidden`: never connected to (cloud metadata, link-local, and everything unusual).
 */
export type AddressKind = "local" | "public" | "forbidden";

/** Metadata services that sit inside ranges which are otherwise private. */
const METADATA = new Set(["169.254.169.254", "169.254.170.2", "100.100.100.200", "192.0.0.192", "fd00:ec2::254", "fd20:ce::254"].map((a) => ipaddr.parse(a).toNormalizedString()));

export function addressKind(address: string): AddressKind {
  if (!ipaddr.isValid(address)) return "forbidden";
  // process() turns ::ffff:a.b.c.d into a.b.c.d, so a mapped address is judged as what it reaches.
  const ip = ipaddr.process(address);
  if (METADATA.has(ip.toNormalizedString())) return "forbidden";
  switch (ip.range()) {
    case "loopback":
    case "private":
    case "uniqueLocal":
      return "local";
    case "unicast":
      return "public";
    default:
      return "forbidden";
  }
}
