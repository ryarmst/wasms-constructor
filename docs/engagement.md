# The engagement file

Every setting of `engagement.yaml`, as `src/config.ts` reads it. An unknown key is an error. [`examples/shopfront.yaml`](../examples/shopfront.yaml) is a working file to copy. With `up -`, the same document comes from standard input.

Addresses are matched with regular expressions, without regard to case.

## Top level

| Key | Default | Does |
| --- | --- | --- |
| `name` | required | Lower-case letters, digits and `-`. Names the run folder, `runs/<name>/`. |
| `scope` | required | What may be reached. See [`scope`](#scope). |
| `states` | required, at least one | The test identities. See [`states`](#states). |
| `rules` | none | What needs approval or is refused. See [`rules`](#rules). Without any, every request waits for a person. |
| `reads` | none | Requests that only read although their method says otherwise. Each is `{ path, operation? }`. See [Say what only reads](../README.md#say-what-only-reads). |
| `protections` | all on | `on`, `off`, or `{ approvals, signOut, readOnlyCrawl }`. See [Turn protections off](../README.md#turn-protections-off). |
| `unattended` | `continue` | What happens when a request needs approval and nobody is watching. `pause` pauses the run. `continue` leaves the request in the queue. |
| `limits` | see below | Rates and totals. See [`limits`](#limits). |
| `identify` | none | `{ headers, userAgent }`, added to every request to a target. See [Test an application on the internet](../README.md#test-an-application-on-the-internet). |
| `upstreamProxy` | none | `{ url, checksAddresses }`. See [Go through a proxy](../README.md#go-through-a-proxy). |
| `invalidCertificates` | `false` | Accepts certificates that do not verify, on target hosts only. |
| `secretsFile` | `secrets.yaml` | Where the secrets are, relative to the folder of the engagement file. See [Secrets](#secrets). |
| `cache` | `true` | A State does not request a static file again. See [Limits and the cache](../README.md#limits-and-the-cache). |
| `serviceWorkers` | `false` | Lets pages start a service worker. |
| `agent` | none | `{ hosts, localHosts }`, the model provider of an agent in the container. See [Keep the agent inside](../README.md#keep-the-agent-inside). |

## `scope`

The scope is checked before the rules, and nothing during a run widens it. See [Say what is in scope](../README.md#say-what-is-in-scope).

| Key | Default | Does |
| --- | --- | --- |
| `targets` | required | Each is `{ origin, paths?, public? }`. |
| `targets[].origin` | required | Such as `http://127.0.0.1:8081`, without a path. |
| `targets[].paths` | everything | Patterns, matched from the first character of the path. |
| `targets[].public` | `false` | The target is on the internet. Without it a target needs a local address, with it a public one. |
| `exclude` | none | Each is `{ url?, path?, method?, operation?, reason }`. It needs a `path` or a `url`, and a `reason`. |
| `signIn` | none | Host names of identity providers, open only while a State signs in. |
| `localSignIn` | none | The same for a provider on this machine or in a private network. |
| `assets` | none | Host names that pages may load scripts, styles, fonts and images from. |
| `unlistedAssets` | `ask` | `allow`, `ask` or `refuse` for asset hosts that are not listed. |
| `until` | none | Such as `2027-01-15T18:00:00Z`. Nothing is sent after it. |

## `rules`

Each rule is `{ name, match, then }`. `then` is `allow`, `ask` or `refuse`. The first rule that matches wins, and a request that none matches waits for a person. All keys of `match` that are given have to fit.

| `match` key | Fits |
| --- | --- |
| `writes` | `true`: writes and deletions. `false`: everything else. |
| `kind` | `read`, `write`, `destructive` or `opaque` (the rules cannot tell what it does). An `allow` rule does not let an opaque request through unless it says `kind: opaque`. |
| `method`, `host`, `port` | As written |
| `path` | A pattern for the path |
| `operation` | A pattern for a GraphQL or SOAP operation, a JSON-RPC method or a parameter such as `action` |
| `bodyField` | A field name, or a list of them, at any depth of the body |
| `signOut` | `true`: requests that look like a sign-out |
| `identityChange` | `true`: writes that look like a change of an account, a credential or a privilege. See [Changes of identity](design.md#changes-of-identity). |

## `limits`

See [Limits and the cache](../README.md#limits-and-the-cache).

| Key | Default | Holds for |
| --- | --- | --- |
| `perSecond` | 20 | The whole run, files of pages not counted |
| `perMinute` | 600 | The same |
| `filesPerSecond` | none | Files of pages |
| `total` | 5000 | Requests of the whole run |
| `writes` | 300 | Writes of the whole run |
| `codes` | 5 | Codes sent to a person, for each State |
| `all` | none | `{ perSecond?, perMinute? }` for everything that is sent |
| `hosts` | none | The same for each host by name. `"*"` is every host without a line of its own. |
| `backOff` | `true` | Leaves a host alone after `429`, or repeated `503` |

## `states`

| Key | Default | Does |
| --- | --- | --- |
| `name` | required | Letters, digits, spaces, `-` and `_`. Names differ, whatever their case. |
| `signIn` | none (anonymous) | `form`, `static` or `person` |
| `secret` | none | The handle of a secret. `form` and `static` need one. |
| `loginUrl` | `/login`, or `/` for `person` | Where the sign-in begins, relative to the first target |
| `loginRequests` | none | `form`: a pattern for the paths of the sign-in's own requests, which the rules let through during the sign-in. Needed when the page hashes the password. |
| `fields` | found by itself | `{ username, password, submit, code }`, selectors of the form |
| `code` | none | `form`: a second factor, `{ from, via, channel, validFor }`. `from` is `person` or `totp`. `via` defaults to `sms`, `validFor` to `5m`. States with the same `channel` sign in one at a time. |
| `checkUrl` | none | An address that answers with 2xx only to a signed-in user |
| `refreshRequests` | `/(refresh\|refresh[-_]?token\|token/refresh\|oauth/token\|renew)(/\|$)` | Requests that renew a session. A read-only crawl lets them through. |
| `header` | `Authorization` | `static`: the header that the secret's `value` is sent in |
| `lend` | nothing extra | `{ headers, localStorage, sessionStorage, cookies }`, lent to a scan besides cookies and `Authorization`. See [Lend a session to a scan](../README.md#lend-a-session-to-a-scan). |

## Secrets

The secrets file holds one entry for each handle. Only its owner may read it (`chmod 600`). Keep it out of git.

```yaml
shop/alice: { username: alice@example.com, password: "..." }
shop/carol: { username: carol@example.com, password: "...", totp: "BASE32SEED" }
shop/key: { value: "Bearer ..." }
```
