# wasms-constructor

Lets a language model explore a running web application and record what it exposes, for building a [WASMS](https://github.com/ryarmst/Web-Application-Surface-Area-Specification) model. The model gets a browser and a request tool for each test identity (a *State*). Everything they send goes through one proxy, which applies rules set by a person.

Phases C1, C2 and C3 of the [design](docs/design.md#phases) are built, except computed sign-in. It was tried on local test applications only. A target on the internet has to be [marked as one](#test-an-application-on-the-internet).

| Read | For |
| --- | --- |
| This file | Running it: the web page, sign-in, scope, the container, limits and what it writes |
| [The engagement file](docs/engagement.md) | Every setting of `engagement.yaml` and of the secrets file |
| [Agent guide](docs/agent-guide.md) | The method that the agent follows. The tool `guide` returns it. |
| [Design](docs/design.md) | Why it is built this way, how requests are classified, and what changed |
| [`examples/shopfront.yaml`](examples/shopfront.yaml) | An engagement to copy |

## Run it

Needs Node 22.13 or later.

```bash
npm install && npx playwright install chromium && npm run build
```

Copy [`examples/shopfront.yaml`](examples/shopfront.yaml), set the target and the States, and put the passwords in a `secrets.yaml` beside it that only you can read. Then start it:

```bash
node dist/cli.js up engagement.yaml
```

It prints the address of its web page and the command that adds it to Claude Code. The agent also needs `wasms mcp`, to hold the model. Start it with the store and the captures of this run, so that the agent can import what it saves:

```bash
claude mcp add wasms -- node <WASMS repository>/packages/cli/dist/cli.js mcp --store ./store --captures runs/<name>/captures
```

[Map an application with an agent](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/agent-mapping.md) has every step from here to a reviewed model, for Claude Code and for other MCP clients. Start the agent in a folder of its own, not beside `engagement.yaml`: an agent that can read files would find the operator token in `runs/<name>/tokens.json`.

## The agent's tools

| Tool | Does |
| --- | --- |
| `guide` | Returns the agent guide |
| `status` | States, person requests, remaining limits, refused and approved requests, counts of leads and of traffic not yet saved |
| `sign_in` | Signs a State in, or returns `waiting` when a person is needed |
| `ask_person` | Asks a person for a code, which goes into a field that the agent does not see, or to do something |
| `wait` | Returns when something that a person or a sign-in does has changed, or after at most 45 seconds |
| `browser_navigate`, `browser_back`, `browser_snapshot` | Open an address, go back, or read the page as text with a reference for each element |
| `browser_click`, `browser_type`, `browser_fill_form`, `browser_select`, `browser_press_key` | Act on an element or press a key |
| `browser_wait` | Waits for a text or for some seconds |
| `send_request` | Sends one request as a State, with its cookies and tokens |
| `send_message` | Opens a WebSocket as a State, sends messages and returns what passed |
| `crawl` | Opens links as a State and changes nothing |
| `analyze` | Reads the recorded scripts and answers, and adds leads |
| `leads` | Lists, adds and settles what may exist and is not confirmed yet |
| `save_capture` | Writes the traffic since the last save to HAR files, and returns counts and the file names |
| `check_rules` | Says what the scope and the rules would do with a request, without sending it |

The server also offers the guide as a prompt named `guide`.

## Watch and decide

The address of the web page contains the operator token, so keep it from the agent. The page shows what waits for you, the States, the scope, the rules and the log. It can pause, resume and stop the run.

A request that matches an `ask` rule waits up to 8 seconds for your decision while the page is visible. After that, or when nobody is watching, it is refused and stays on the page. The agent sees your later decision in `status` and tries again.

| Choice | Covers |
| --- | --- |
| Allow once | This request, one time |
| Allow for this run | This request, with the same values, until the run stops |
| Always allow | Every request that fits a new rule, whatever its State, query and body. The page shows the rule first. It is added to `engagement.yaml`. |
| Refuse | This request, for the rest of the run |

"This request" means the same State, method, address, headers and body. Fields that change each time, such as a CSRF token, may differ, and the page names them. A request too large to show cannot be approved.

### Say what only reads

The rules go by the method of a request, so they take a `POST` for a write. GraphQL queries and the reading methods of WebDAV are known to be reads. Name others that an application has, and they pass as reads, do not count against the limit of writes, and work during a crawl:

```yaml
reads:
  - { path: "^/api_jsonrpc\\.php$", operation: "\\.get$" } # JSON-RPC, SOAP, or a parameter such as action=
  - { path: "^/message-bus/[^/]+/poll$" } # without an operation: every request to this path
```

A request with several operations is a read only if all of them match. One that names a deletion or a sign-out, asks for another method or cannot be read stays what it is.

### Changes of identity

The example holds every write that would change an account, a way to sign in, or what somebody may do, with one rule:

```yaml
rules:
  - { name: no identity changes, match: { identityChange: true }, then: ask }
```

It goes by the fields of the body as well as by the path: `password`, `email`, `role`, `admin`, `permissions`, `groups`, flags such as `canManage`, the secret of a second factor, a new API token, and any write to `/admin/users` or `/users/{id}`. A field counts by its whole name, so `rolePlay` does not. A change of a password or an e-mail address always counts, also of one's own. A State's sign-in does not. The [design](docs/design.md#changes-of-identity) has the whole list, which is in `src/identity.ts`.

### Turn protections off

Three protections can be switched, each for itself or all together. All are on at first. On an isolated test system where nothing can be lost, turn them off, and the run needs nobody.

| Protection | On | Off |
| --- | --- | --- |
| `approvals` | A request that matches an `ask` rule, or no rule, waits for a person | It is sent, and logged with the rule and `approvals are off` |
| `signOut` | A crawl leaves out addresses that look like a sign-out, if only a script names them or if `approvals` is off | A crawl opens them, unless a rule holds them back |
| `readOnlyCrawl` | Pages cannot write during a crawl, and it leaves out addresses such as `?action=host.delete` that only scripts name | The rules decide about what pages send by themselves, and a crawl opens those addresses. It still sends no form. |

The scope, rules that say `refuse`, and the limits always hold.

| Where | How |
| --- | --- |
| The web page | The section *Protections* |
| At the start | `up engagement.yaml --unprotected` |
| `engagement.yaml` | `protections: off`, or for example `protections: { approvals: off }` |
| The operator API | `POST /protections` with `{"approvals": false}` |

In the terminal, during a run:

```bash
node dist/cli.js protections engagement.yaml off
```

```bash
node dist/cli.js protections engagement.yaml on approvals
```

The agent sees in `status` what is off and cannot change it.

Changes to the rules and exclusions on the page hold for this run. Nothing on the page can widen the scope, except that you can allow asset hosts when `unlistedAssets` is `ask`.

With `unattended: pause` in `engagement.yaml`, the run pauses when a request needs approval and nobody is watching. The default, `continue`, leaves the request in the queue.

The terminal can do the same for single requests. `answer` reads a code without showing it:

```bash
node dist/cli.js requests engagement.yaml
```

```bash
node dist/cli.js approve engagement.yaml <id>
```

```bash
node dist/cli.js answer engagement.yaml <id>
```

`approve` allows once, unless it gets `--for-run`, `--always` or `--refuse`.

## Sign in with a form

A State with `signIn: form` is filled in from its secret, on the page at `loginUrl` (`/login` unless it says otherwise). The constructor types once the page's scripts have run and it has stopped loading. Set `fields` when it does not find the fields or the button.

The sign-in worked when the login form, and the code field if there is one, are gone. A page that the server sends in answer with a status of 400 or more is a failure, unless `checkUrl` answers with 2xx. An error page with status 200 still passes, so the answer of `sign_in` says that success is assumed.

A second factor comes from `code`: `{ from: totp }`, or `{ from: person, via: sms }` for a code that a person types.

## Sign in yourself, or take a State over

For SSO, a push message or a CAPTCHA, a person signs in. The machine that runs the constructor needs a display for this.

```yaml
scope:
  targets: [{ origin: "https://shop.example" }]
  signIn: [login.idp.example, cdn.idp.example] # every host the sign-in needs
  # localSignIn: [idp.test] # for a provider on this machine or in a private network
states:
  - { name: Sam, signIn: person, loginUrl: /, checkUrl: /api/me }
```

When the agent or you ask for a sign-in, a browser window opens on that display at `loginUrl`. Sign in there and press **I am signed in** on the web page, or use `answer` in the terminal. You have 20 minutes. If `checkUrl` says that you are not signed in, you are asked again. The agent goes on in the same window, so leave it open.

If the window seems stuck, look at the request on the web page. It lists the hosts that were blocked. A CAPTCHA, for example, needs the hosts of its provider under `signIn`. These hosts are open only while the State signs in, and their traffic is not recorded. A password typed into a page of a target host is recorded, as with form sign-in.

**Take over** opens the page of any State in a window for you. The agent works with other States until you press **Hand back**, and is then told which requests you sent. Quitting the browser hands the State back too; closing only the window does not. The same window helps when the agent asks you to do something on a page.

| In your window | |
| --- | --- |
| Scope, exclusions and limits | Hold as for the agent |
| Rules that say `ask` | Count as approved, and are logged as sent by a person |
| Rules that say `refuse` | Still refuse |

When a State first moves into a window, its page is loaded again at the same address. What the page kept only in memory or in IndexedDB is lost.

## Lend a session to a scan

A scan engine that cannot sign in by itself can borrow the session of a State that signs in with a form or by a person. One party uses a session at a time: while it is lent, the State's pages are stopped, its proxy lets nothing out, and the agent is told to work with another State.

```yaml
states:
  - name: Alice
    signIn: form
    secret: alice
    checkUrl: /api/me # answers with 2xx only when signed in
    lend: { headers: [X-CSRF-Token], localStorage: [token], sessionStorage: [] }
```

Cookies of target hosts and the `Authorization` header are always lent. Everything else has to be named under `lend`. A cookie that a sign-in host gets as well is left out and listed in `leftOut`, unless `lend: { cookies: [...] }` names it.

| Request, with the operator token | Does |
| --- | --- |
| `POST /loans` `{state, minutes, for}` | Borrows. Signs the State in first when it has no session, or when `checkUrl` says that it is not good any more. |
| `POST /loans/renew` `{id, minutes}` | Signs in again and answers with the new session |
| `POST /loans/extend` `{id, minutes}` | Moves the end of the loan |
| `POST /loans/return` `{id, session}` | Gives the State back, with the scan's current values in the form they were lent in |
| `GET /loans/<id>` | The loan, with the session while its status is `lent` |

A loan lasts 15 minutes unless `minutes` says otherwise (at most 240), and never beyond `until` of the scope. When a person has to give a code or sign in, the answer has the status `waiting` and no session. Ask again with `GET`.

`expires` of a cookie is in seconds since 1970, or -1 for a cookie that ends with the browser. While the run is paused, a session can be returned with its values, and is then not checked.

Returning without `session` works only if `checkUrl` shows that the old session is still good. Otherwise the State has to sign in again. The same happens when a loan runs out, when a person takes the State back on the page, and when the constructor stops.

The scan's own requests do not pass through this proxy. The rules, the limits and **Pause** do not reach them, so the scan needs a scope check of its own. It should send the headers and the user agent it was lent.

## Keep the agent inside

The rules cover what goes through the constructor. An agent with a shell could go around them with `curl`, or read the operator token from the run folder. The container prevents that. It has no network. From inside, the agent reaches three things, through sockets that `up` opens:

- the constructor's tools
- a WASMS store, if you name one with `--wasms`. The agent reads it, imports the captures of this run into it and proposes changes. Changes to what a person wrote or accepted wait for a person.
- the hosts of the model provider that you list

You need Docker on Linux. Build the image once. It contains Claude Code:

```bash
docker build -t wasms-constructor-agent container
```

Name the model provider in `engagement.yaml`:

```yaml
agent:
  hosts: [api.anthropic.com]
  # localHosts: ["localhost:8443"] # a model or gateway on this machine or in a private network
```

Both lists take names, not addresses, and both need TLS. A local model server that speaks plain HTTP, as Ollama and vLLM do by default, needs a proxy with TLS in front of it.

Start the constructor, and then the agent in a second terminal:

```bash
node dist/cli.js up engagement.yaml --wasms ./store
```

```bash
node dist/cli.js agent engagement.yaml --env ANTHROPIC_API_KEY
```

| Option of `agent` | Does |
| --- | --- |
| `--env <NAME>` | Passes on a variable from your environment, such as the key of the model provider. Can be repeated. |
| `--work <folder>` | Gives the agent a folder of yours to read and change, as `/work`. It is refused if it holds or lies in something that must stay out of the agent's hands: the engagement, the secrets, the run, the store, the model given with `--model`, the `wasms` command or the constructor itself. Without `--work`, `/work` is empty, holds up to 1 GB and is lost at the end. |
| `--image <name>` | Uses another image. Base it on the stage `fence` of `container/Dockerfile`. |
| `-- <command>` | Starts something else than Claude Code. The file `/run/constructor/mcp.json` tells a harness how to connect. |

`--wasms` runs the `wasms` command outside the container. `WASMS_CLI` names another path for it.

The container gets at most 4 GB of memory.

What the container does not prevent:

- What the agent sees goes to the model provider. A provider with tools of its own that fetch web pages is also a way to public addresses. Turn those tools off in your account if it lets you.
- With `--work`, the agent can change programs and settings in that folder. Look at them before you run them outside.
- It shares the kernel with your machine, as every container does.
- The agent cannot open files of the run folder. With `--wasms`, it imports the saved captures through the `wasms` tools, which read only `runs/<name>/captures/`. Stored exchanges are kept as captured, so the agent can read the cookies and tokens of the test accounts in them.

## Options

| Option | Does |
| --- | --- |
| `--port <n>` | Uses another port than 4747. Give the same one to `answer`, `approve` and `requests`. |
| `--run-dir <folder>` | Uses another run folder than `runs/<name>` |
| `--json` | Prints one line of JSON when ready (port, run folder, token file, hash of the scope), and everything else to standard error |
| `--show-browser` | Shows the browser windows |
| `--wasms <store>` | Lets an agent in the [container](#keep-the-agent-inside) read this WASMS store, import captures into it and propose changes |
| `--model <folder>` | Also refuses what this WASMS application folder leaves out. `--engagement <name>` chooses one if it has several. |
| `WASMS_CONSTRUCTOR_CHROMIUM` | Path of a Chromium to use instead of Playwright's |

`up` checks that `secrets.yaml` has every secret the States name. It reads the values only when a State signs in or sends its first request, so a corrected password counts from the next sign-in, without a restart. A State with `signIn: static` keeps its value until the run stops.

## Say what is in scope

`scope` holds what the client agreed to. It is checked before the rules, so a rule cannot let through what the scope leaves out.

```yaml
scope:
  targets:
    - { origin: "http://127.0.0.1:8081", paths: ["^/portal/", "^/api/", "^/login$"] } # without paths: everything
  exclude:
    - { path: "^/api/payments/", reason: The payment provider did not agree }
    - { path: "^/graphql$", operation: "^refund", reason: Refunds go to the bank }
  signIn: [login.idp.example] # public addresses only; others go under localSignIn
  assets: [cdn.example]
  unlistedAssets: refuse # or ask, allow
  until: 2027-01-15T18:00:00Z
```

Earlier versions had `targets`, `signIn`, `assets` and `unlistedAssets` at the top level. They now belong under `scope`, and `up` says so when it finds the old form.

`--model` only takes refusals from a model, never targets. It prints what it took, and stops if it cannot tell what an exclusion means. For a group, it refuses the Interactions that the model knows. Pages nobody has mapped yet need a path under `exclude`.

Another program can pass the engagement on standard input with `up -`. The run folder is then `runs/<name>` in the current folder, and `answer`, `approve` and `requests` take that folder in place of the file. An *always allow* rule is then not stored. That program finds it in the log as `rule-always`, and in `alwaysRules` of `GET /state`.

## Test an application on the internet

A target needs a local address unless it says `public: true`. With that, it needs a public address, so its name cannot lead into your own network. `up` checks this at the start, and the proxy checks it for every connection.

```yaml
scope:
  targets: [{ origin: "https://app.example.com", public: true }]
  unlistedAssets: ask
identify:
  headers: { X-Bug-Bounty: my-handle }
  userAgent: bounty/my-handle # comes after the browser's own
limits: { all: { perSecond: 5 }, perMinute: 120, total: 2000, writes: 20 }
```

`identify` is added to every request to a target, also to WebSockets and sign-ins, and a page cannot change it. Asset and sign-in hosts do not get it. A scan that borrows a session gets it with the session.

The rules are the same for public targets as for local ones. The example lets writes through without asking, so change *other writes* to `ask` before you use it on an application that other people use, and run the agent in the [container](#keep-the-agent-inside).

## Go through a proxy

With `upstreamProxy`, every connection to a target, an asset host or a sign-in host goes through an HTTP or SOCKS5 proxy, such as an SSH tunnel. If the proxy fails, the request fails. Nothing goes out directly instead, and `up` stops if the proxy is not there.

```yaml
upstreamProxy: { url: "socks5://127.0.0.1:1080" }
```

| `url` | `checksAddresses` | Who looks names up | Who checks where a name leads |
| --- | --- | --- | --- |
| `socks5://` or `http://` | not set | This machine | The constructor. The proxy gets the address it checked. |
| `socks5h://` or `http://` | `true` | The proxy | The proxy |

If the names of the application must not show up in the DNS of this network, the proxy has to look them up. The constructor then cannot see where a name leads, so a name could lead into the network behind the proxy. Set `checksAddresses: true` only if the proxy refuses private addresses itself. `socks5h://` without it is an error. A plain `ssh -D` tunnel does not check anything. Addresses that are written out in the scope are always checked.

`127.0.0.1` means the machine of the proxy then. A user name and password for the proxy are not supported. The [container](#keep-the-agent-inside) reaches the model provider directly, and a scan that borrows a session sends its requests by itself.

## Limits and the cache

| Setting | Default | Holds for |
| --- | --- | --- |
| `perSecond` | 20 | The whole run. A request over it waits. |
| `perMinute` | 600 | The whole run. A request waits up to 20 seconds, and is then refused. |
| `filesPerSecond` | none | Files of a page, see below |
| `total`, `writes` | 5000, 300 | The whole run |
| `codes` | 5 | Codes sent to a person, for each State |
| `all` | none | Everything that is sent, files included |
| `hosts` | none | The same for one host. `"*"` stands for each host without a line of its own. |
| `backOff` | true | Leaves a host alone that says it gets too much, see below |

For a program that asks for a pause between requests to a host, such as 500 ms, set `hosts: { "*": { perSecond: 1 } }`. With `perSecond: 2`, two requests can leave at the same moment.

Scripts, styles, fonts and images that a page loads do not count, and neither do the scripts and source maps that `analyze` fetches. `status` shows how many there were. Nothing slows them down unless you set `filesPerSecond`. Files over it wait, and none is refused.

When a program limits every request, or an application can take only a few, use `all` or `hosts`. Both count files and other requests together, over all States, and hold in any second and any minute, besides the limits above:

```yaml
limits:
  all: { perSecond: 5 } # what the program allows
  hosts:
    "*": { perMinute: 120 }
    api.example.com: { perSecond: 1, perMinute: 30 }
```

A write that a page sends when it is only opened, such as a question for news every minute, counts once toward `writes` for each State. Every repetition still counts toward `total`. What is sent during a click counts each time.

Files leave a quarter of each minute to other requests, and a request goes before the files that wait for the same second. Files still wait as long as they take, so pages load slowly: with 30 requests a minute, a page with 50 files needs about two minutes. `crawl` waits for the scripts and styles of a page. If one call is too short for them, the next call opens the page again and takes from the cache what has arrived. The files of a page that was left are forgotten. A sign-in host counts only if `hosts` names it. Write a host without its port. One that is not in the scope is an error, unless `unlistedAssets` lets pages ask for others.

A host that answers `429` gets nothing for as long as its `Retry-After` says, at most an hour. Without that header it is 10 seconds, and twice as long each time, up to 5 minutes. A `503` can be about one request, so without the header it takes three in a row. Requests that would wait longer than 20 seconds are refused, and files wait. This holds for sign-in hosts too. `status` and the page show it, and the log has it as `back-off`. `backOff: false` turns it off, for example to test a rate limit.

A file that a page fetches ahead, as with `<link rel="prefetch">`, is a file of the page too.

The cache saves requests. A file that a State has received is not requested again until the State signs in anew, a person had it, or the run stops. Each State has its own cache, because the application may give them different files. What the agent requests with `send_request` is always sent. Not kept are files marked `no-store` or `no-cache`, files that set a cookie or vary by cookie, and answers without a file name such as `.js` or `.png`, unless the application says how long they last, or says with `public` that a script or style is the same for everyone. A file from the cache is in the log as `from-cache`, and not in the HAR file a second time. `cache: false` turns it off.

Pages cannot start a service worker. One fetches the files of the whole application ahead, as a script does, so each of them would count: Mealie's used about 180 requests for each State that signed in. `serviceWorkers: true` in `engagement.yaml` allows them, for an application that does not work without.

## Discover what the traffic does not show

The agent has three tools for this. [The agent guide](docs/agent-guide.md) has the method.

- `crawl` opens links as a State, also routes behind `#` such as `/#/orders`, but not links that a script turns into a write. It clicks nothing and sends no form. It opens pages of a new kind first, and at most 8 of one path, so a list that can be sorted does not use up the run. The same page of another project or branch waits behind pages that are new, and links that lead out of the scope come last.
- `analyze` reads the collected scripts and answers without a model, and fetches scripts that were named but not loaded. Scripts that stand in a page, in an attribute such as `onclick` or in JSON are read too. If it takes longer than 40 seconds, the next call returns the result. The answer holds the `client` block for WASMS.
- `leads` lists, adds and settles what may exist and is not confirmed yet.

Some applications have one address for everything and a parameter that chooses, such as `/index.php?action=order.edit`. Each fixed value of such a parameter is a lead of its own. The names that count are in `src/dispatch.ts`, for example `action`, `page`, `do` and `cmd`. Rules with `operation` see the values of `action`, `act`, `do`, `op`, `operation`, `cmd`, `command`, `task` and `method`.

`analyze` also works on a recording from any tool, without sending anything:

```bash
node dist/cli.js analyze capture.har --out leads/
```

The recording needs the bodies of the scripts. Requests to the host with the most entries count as the application.

## What it writes

Everything goes to `runs/<name>/` beside the engagement file, readable only by you.

| File | Holds |
| --- | --- |
| `001-alice.har` | Traffic of one State since the last save, target hosts only, with the messages of WebSockets. Import the files of all States together with `wasms import har`. What is longer than 64 MB goes on in a file with the next number. |
| `001-alice.context.jsonl` | One line for each entry of the HAR file: State, who sent it, the tool that caused it, the hash of the scope, and the script position |
| `scripts/` | Every script the browser loaded, named by the hash of its content, with an index |
| `leads.jsonl` | Leads, one line per change. The last line of an id counts. |
| `client.json` | For you; the agent gets it in the answer of `analyze`. From the last analysis: routes, storage, message listeners, sinks and bundles for WASMS's `client` block, how writes are protected against forged requests, keys (shortened), other hosts, and places that were not worked out |
| `log.jsonl` | Tool calls, requests, refusals, approvals, changes by the operator, sign-ins, uses of secrets (without the value), person requests and WebSocket messages |
| `captures/` | The HAR files and their context again, and nothing else. It exists from the start of a run, so `wasms mcp` can be started before anything is recorded. It is the folder for `wasms mcp --captures`, which must not read the rest of the run folder. |
| `agent/` | Sockets and the agent's token, for the container |
| `sessions/`, `tokens.json` | Sessions and access tokens, reused after a restart |

HAR files contain the test passwords and codes that were sent. Use accounts made for testing.

## Limits of this version

- No target on the internet has been tried yet. The tests stand in for one with a public address that leads to a local server.
- An approval in the browser that comes after the 8 seconds does not repeat the click. The agent has to repeat the step.
- A browser or Burp extension has no token of its own yet.
- A person cannot sign in with a passkey or from another machine. Computed sign-in is not built.
- `analyze` reads scripts without running them. It misses addresses that come from configuration or an answer, and lists the places it gave up on. It does not follow what a data-fetching library later passes to a request, so some bodies are missing.
- Very large front ends take long: about 30 seconds and 2.5 GB of memory for 28 MB of scripts. Reading stops after 60 seconds and says that the results are incomplete. Single scripts over 12 MB are left out.
- A harness with a shell that runs outside the [container](#keep-the-agent-inside) can go around the proxy and read the run folder.
- The container was tested with Docker on Linux only.
- Script positions are missing for requests from workers and for the first requests of a new window.

## Test it

```bash
npm run typecheck && npm test
```

`test/scope.test.ts` covers the scope, `test/secrets.test.ts` the secrets, `test/approvals.test.ts` what an approval covers, `test/operator.test.ts` the operator interface and its page, `test/loans.test.ts` the lending of sessions, `test/window.test.ts` the window for a person, `test/container.test.ts` the container (its last part needs Docker), `test/real.test.ts` public targets, the cache and routes behind `#`, `test/limits.test.ts` the limits, `test/upstream.test.ts` the proxy, and `test/cover.test.ts` covers C2. `test/fence.test.ts` is the exit test of C1: each way a page can send a request, and what must not get out.

Without a display, `test/window.test.ts` opens its windows hidden. To test it with real ones there, run it through `xvfb-run`.

On GitHub, [`ci.yml`](.github/workflows/ci.yml) runs all tests for every pull request and for `main`, with the browser that belongs to the installed Playwright, a display and Docker.
