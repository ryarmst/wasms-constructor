# wasms-constructor: design

Status: revised 2027-01-02. **Phase C1 is built** except for its shopfront run, **C2** except for computed sign-in and its measurements, and all six steps of **C3**. C4, C5 and what is marked as not built are proposed. The revision of 2026-12-28 settled who supplies the scope and the secrets, and how a signed-in session reaches the scan engine ([Orchestrator #18](https://github.com/ryarmst/The-Orchestrator/issues/18) and [#19](https://github.com/ryarmst/The-Orchestrator/issues/19)). [The last section](#changes) lists what changed and why.

## Purpose

`wasms-constructor` lets a language model explore a running web application and build its [WASMS](https://github.com/ryarmst/Web-Application-Surface-Area-Specification) model, alone or alongside a person who is testing the same application. A person starts it from a coding harness such as Claude Code. The agent then works with two MCP servers:

| Server | Job | Sends traffic |
| --- | --- | --- |
| `wasms-constructor` | Reaches the application: browser, requests, sessions, scope, approvals, capture. Collects leads. | Yes. The agent has no other way to send any. |
| `wasms mcp` | Holds the model: queries, imports, mapping, checks, a list of what is unknown | Never |

WASMS keeps crawling and testing outside its own repository ([ADR 0019](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/decisions/0019-testing-boundary.md)). Its [M6 plan](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/notes/m6-plan.md) leaves the exploration loop to a future orchestrator, with an ordinary agent driving it until then. This project gives that agent its tools.

**In scope:** finding what the application exposes, and recording what each test identity gets from it with ordinary requests.

**Out of scope:** attack payloads, fuzzing, race conditions and malformed requests. Those belong to the Orchestrator and [`http-engine`](https://ryarmst.github.io/http-scan-engine/), which already has rate budgets, scope limits and wire-level control for them.

### Ways to start

A first crawl from a URL is one use. The same process also adds to a model that already exists.

| Starting point | What it adds | Sends traffic |
| --- | --- | --- |
| A URL and test accounts | A first model | Yes |
| An existing model | Follows its open leads, suggestions and untested cells | Yes |
| A HAR file, Burp export or folder of scripts | Leads from the scripts and responses in it | No |
| Two States | Scripts, routes and fields that only one of them receives | Yes |
| A new deployment | Leads from the scripts that changed since the last run | Yes |
| A person testing by hand | Flows and areas the agent cannot reach | The person does |
| Source code, OpenAPI, a GraphQL schema or WSDL | Leads for routes that traffic never showed | Only to fetch a schema |

## What the design rests on

### The mapping experiment

In December 2026, twelve agents mapped three test applications: shopfront (REST), bookhive (GraphQL) and ledgerline (SOAP and signed REST).

| Finding | Consequence here |
| --- | --- |
| Black-box runs found 75% to 83% of the API. Runs given the source found all of it. | Ask for source or an API description first. The agent reads the source itself. |
| The browser runs did best of the black-box runs (50 of 60 items, against 45 and 46). They found the routes the interface calls and missed the rest. | Use the browser, direct requests and the application's scripts together, and report what was never reached. |
| Two agents changed a test user's role by sending a `role` field to a GraphQL mutation. | Rules must look inside request bodies. A rule on method and path sees only `POST /graphql`. |
| Every agent wrote its own capture and generator scripts. | Capture and import are tools. |
| Short briefs did as well as long ones. | The agent guide stays to about a page. |
| Every graph passed lint, including those missing a quarter of the surface. | Record how each request was found, and compare against known answers when measuring. |

### Where requests can be stopped

A test page tried nine ways of reaching a server outside the scope. The table shows which requests arrived (Playwright 1.57, Chromium, 2026-12-23).

| Request | Playwright `route()` | CDP `Fetch` on the page | Policy proxy |
| --- | --- | --- | --- |
| `fetch`, `sendBeacon`, `fetch` in a worker | stopped | stopped | stopped |
| Redirect of a `fetch`, an image, a frame or a navigation | **arrived** | stopped | stopped |
| WebSocket | **arrived** | **arrived** | stopped |
| `fetch` in a service worker | stopped | **arrived** | stopped |

`route()` runs only for the first URL of a redirect chain. A rule set enforced there would let any in-scope redirect leave the scope.

Further tests on 2026-12-27 looked for gaps in the proxy itself (`mockttp` 4.8, Chromium):

| Test | Result | Consequence |
| --- | --- | --- |
| WebRTC from a page behind the proxy | STUN packets went straight out, and so did the DNS lookup for the STUN server | Start Chromium with `--force-webrtc-ip-handling-policy` and `--webrtc-ip-handling-policy`, both set to `disable_non_proxied_udp`. The headless shell obeys only the first and full Chromium only the second. |
| Connecting to an address that was checked first | `mockttp` accepts other DNS servers but no lookup function of ours. Sending its connections through a small local *dialer* worked for HTTP, HTTPS and WebSocket. | The dialer opens every outgoing connection |
| Rules on WebSocket messages | `mockttp` reports messages but cannot refuse one. A relay behind it refused a message containing `role` and passed the next one on. | WebSockets go through the relay |
| A body above `mockttp`'s size limit | The rules saw 0 bytes and the application received 5,025 | A body the rules cannot see is *opaque*, and has its own rule |
| `Sec-Fetch-Dest` on plain HTTP | Chromium did not send it | Assets cannot be recognised there |

Four related points were tested with the same setup:

- With `ignoreHTTPSErrors`, the browser accepted certificates made by the proxy without a CA being installed, including for a site with HSTS preloading and pinned keys. The proxy saw the method and path of every HTTPS request.
- `mockttp` (Apache-2.0, TypeScript) worked with one port per State.
- Playwright's `context.request` went through the same proxy and shared cookies with the browser, including one that changed on every response.
- Stable Playwright (1.66.1) has a public snapshot for language models, `ariaSnapshot({ mode: "ai" })`. Its element references worked for filling a field and clicking a button, so `@playwright/mcp` and its pre-release Playwright are not needed.

These tests ran on local servers. HTTP/2 to a real server, QUIC, DNS prefetching, large downloads and sites that fingerprint TLS clients are untested.

### What scripts show that traffic does not

A small single-page application was built, bundled and minified, then loaded once.

| Source | Found |
| --- | --- |
| Traffic | 1 API request |
| Parsing the scripts that loaded | 3 more calls with method, path and body fields, among them `PUT /admin/users/{}/role` with `role` |
| Parsing a script that never loaded | 1 more call, for administrators |
| The browser's debugging protocol | The script position the API request came from, and the functions that never ran |

This application had one simple request function. Real bundles are harder, and C2 measures how much this finds.

WASMS drops this material today. Its HAR importer skips scripts, and evidence keeps no script bodies. Two different scripts of the same size at the same URL got the same evidence hash.

## Architecture

```mermaid
flowchart LR
    Person((Person))
    Agent["Agent in a harness"]
    Burp["Burp<br/>extension"]
    subgraph C["wasms-constructor (one process)"]
        MCP["MCP endpoint"]
        Op["Operator interface<br/>and web page"]
        Ctx["One browser context<br/>per State"]
        Proxy["Policy proxy<br/>one port per State"]
        Dial["Dialer"]
        Run["Run folder<br/>HAR files, scripts,<br/>leads, log"]
    end
    W["WASMS store<br/>and wasms mcp"]
    App["Application"]

    Person <--> Op
    Person --> Burp
    Burp -- suggestions --> W
    Burp --> App
    Agent <--> MCP
    Agent <--> W
    Op --> Ctx
    MCP --> Ctx --> Proxy --> Dial --> App
    Op --> Run
    Proxy --> Run --> W
```

**The proxy is the single point of control.** Everything the constructor sends goes through it: pages, scripts, redirects, WebSockets, service workers and direct requests. It decides, records and forwards. If it stops, nothing gets out.

**The dialer opens every outgoing connection.** For each connection it resolves the host, checks the address, and connects to that same address. Refusing a private or metadata address here covers every host group and every redirect.

**One port per State** tells the proxy who is asking. Every exchange is recorded with its State, so nothing has to be guessed later from cookies. Each port asks for a password that only the constructor's own browser has.

**One browser context per State** is the only holder of that State's session. Direct requests use the same context through `context.request`, so there is no second cookie jar to keep in step.

**The browser reports what a proxy cannot see:** which script position sent a request, `postMessage` listeners, storage keys and the functions that never ran. This is for discovery only. No rule depends on it, because a page can interfere with it.

**One long-running process** serves the MCP endpoint (Streamable HTTP) and the operator interface on a loopback port. Sessions, waiting requests and leads survive when the harness restarts or compacts its context.

```bash
wasms-constructor up engagement.yaml
claude mcp add --transport http constructor http://127.0.0.1:4747/mcp --header "Authorization: Bearer <agent token>"
claude mcp add wasms -- wasms mcp --store ./store
```

### The operator interface

People and their tools use one interface, with commands over HTTP and a stream of events. The web page, the extensions and the Orchestrator can all be clients of it.

| Area | Functions |
| --- | --- |
| Run | Pause, resume, stop, limits, log |
| States | Sign in, take over, hand back, import a session, [lend a session](#lending-a-session) |
| Person requests | List, answer, refuse |
| Scope | Read, narrow for this run |
| Rules | Read, change for this run |
| Leads | List, add, take |
| Files | Fetch HAR files and scripts, so that clients do not need the same disk |

Built so far, all with the operator token:

| Address | Does |
| --- | --- |
| `GET /` | The web page. It holds no data and needs no token; the token comes in the fragment of its address. |
| `GET /state` | Everything the page shows, apart from the log |
| `GET /events` | One JSON object per line: the state after each change, and each line of the log. With `?attended`, requests are held for a decision while the connection is open. It begins with the last 300 lines of the log. A client that was away longer finds the rules from *always allow* in the state, and the rest in `log.jsonl`. |
| `GET /requests`, `GET /pictures/<id>` | Open person requests, and the picture that belongs to one |
| `POST /requests` | Answers or refuses a person request |
| `POST /approvals` | Decides one or more requests: `once`, `run`, `always`, `refuse` |
| `POST /hosts` | Allows or refuses an asset host that pages asked for |
| `POST /rules`, `POST /scope` | Replaces the rules, or narrows the scope, for this run. New rules come with the `rulesVersion` they were made from, so a change made meanwhile is not lost. |
| `POST /protections` | Turns `approvals`, `signOut` or `readOnlyCrawl` on or off |
| `POST /sign-in` | Signs a State in |
| `POST /take-over`, `/hand-back` | Gives a State to a person in a window, and back to the agent |
| `POST /window` | Brings that window to the front, or opens one for something the agent asked the person to do |
| `POST /loans`, `/loans/renew`, `/loans/extend`, `/loans/return` | [Lends a session](#lending-a-session) and takes it back |
| `GET /loans/<id>` | A loan, and the session while it is lent |
| `POST /run` | `pause`, `resume`, `stop` |

Each `POST` answers with the state after it, or with status 409 and the reason.

Importing a session belongs to no step yet. Leads, files and the helper token come with the first extension (C4).

There are three tokens:

| Token | Held by | Allows |
| --- | --- | --- |
| Agent | The harness | The MCP tools |
| Helper | An extension | Listing and adding leads, answering person requests of the `code` kind |
| Operator | The person and the Orchestrator | Everything else, including approvals, rules and lending a session. Nobody can widen the scope. |

### Alone or under the Orchestrator

[The Orchestrator](https://github.com/ryarmst/The-Orchestrator) will manage engagements, credentials and scans for all projects of this family. The constructor works with it or without it, and has one format for its configuration in both cases.

| | Alone | Under the Orchestrator |
| --- | --- | --- |
| Scope, rules, limits, States | `engagement.yaml`, written by a person | The same document, generated from the engagement and passed on standard input (`wasms-constructor up -`) |
| Secrets | `secrets.yaml`, readable only by its owner | A [secret provider](#secrets) |
| Exclusions from the WASMS model | `--model <folder>` | Already in the document |
| An *always allow* choice | The command line adds the rule to `engagement.yaml` | Sent as an event. The Orchestrator checks it and stores it. |
| Approvals and person requests | The constructor's web page or terminal | The same interface, shown wherever the Orchestrator chooses |

Standard input keeps the document, and the token of the secret provider in it, out of files, command lines and environment variables that other programs can read. The constructor never rewrites its configuration.

The Orchestrator can run an agent against the MCP endpoint, or call the operator interface without a model, for example to sign in and lend the session to `http-engine`. The agent loop itself stays outside this process. The interface is not frozen until the Orchestrator uses it.

### Keeping the agent inside the fence

The proxy governs what the constructor sends. It cannot govern a harness that also has a shell: `curl`, a script or a web-fetch tool would bypass it, and the shell could edit the configuration or call the operator interface. A prompt asking the agent not to do that is not a control.

| Target | Requirement |
| --- | --- |
| Local test applications | A normal harness is acceptable. |
| Anything else | The agent has no shell and no web tools, only the two MCP servers. Alternatively it runs in [the container](#the-container), whose only routes lead to the two MCP servers and its model provider. |

In both cases the configuration is read once, at startup, from outside the agent's working folder or from standard input.

#### The container

The container has no network at all (`--network none`), so there is nothing that a firewall rule would have to block. The constructor runs outside, where it has its browser and the person's display. The two meet in one folder of the run, `agent/`, which is mounted read-only:

| File | Leads to |
| --- | --- |
| `constructor.sock` | `/mcp`, with the agent token, and tunnels to the hosts under `agent` in the engagement. Every other address is refused, also with the operator token. |
| `wasms.sock` | `wasms mcp` on one store. The constructor starts it outside for each connection, so the agent gets its answers and not its files. |
| `mcp.json` | The configuration of both servers for a harness, with the agent token |

A small program starts first in the container. It refuses to go on if there is a network or if the constructor does not answer as expected. Then it opens port 4747 on the container's own loopback, passes everything into `constructor.sock`, and starts the harness with that port as its proxy.

| Way around | Closed by |
| --- | --- |
| A host of the model provider that is the application | The engagement is refused when a host under `agent` is a target or a sign-in host |
| A provider's name that points to this machine | `hosts` need a public address, `localHosts` a local one |
| Another site behind the provider's CDN | The TLS greeting has to name the same host, once and in the open. So a local model needs TLS too. A different `Host` header inside the connection cannot be seen, and is left to the CDN. |
| The engagement, the secrets, the tokens, the store or a program that runs outside, in the agent's work folder | `up` lists them in `keep-out.json`, which the container does not see. `agent` refuses a folder that contains one of them, lies in one, or contains a link on the way to one. |
| The memory of the host | The container gets 4 GB, and its folders in memory 2 GB of that |
| An image of the same name in a registry | Docker is told never to fetch one |

Three things stay open. The provider sees what the agent sees, and its own tools for fetching pages reach public addresses. The container shares the kernel of its host. And the agent can read what was captured: `wasms mcp` runs outside with the store and `captures/`, a folder of the run that holds only the HAR files and their context, so the agent imports captures and proposes changes itself. Exchanges are stored as captured, with the cookies and tokens of the test accounts. Changes to what a person wrote or accepted wait for that person (WASMS ADR 0030).

## Scope and rules

Three layers decide about a request. Each can only take away from what the one before it leaves.

| Layer | Says | Comes from | Can a person override it during a run? |
| --- | --- | --- | --- |
| **1. Engagement scope** | What the client agreed to | `engagement.yaml` or the Orchestrator | No. It can be narrowed. Widening needs a change at the source and a restart, which keeps saved sessions. |
| **2. Exclusions from the model** | What is dangerous in any test, and what this test leaves out | WASMS | No |
| **3. Rules** | What needs care inside the scope | The configuration, and choices made during the run | Yes, by approving |

Scope is checked before the rules and separately from them. The rules cannot hold it, because the first matching rule wins: an *allow* near the top would let through what a later rule was meant to keep out. A request refused by scope never becomes an approval card, and `check_rules` names the layer that refused.

### Engagement scope

```yaml
scope:
  targets:
    - { origin: "https://shop.example", paths: ["^/portal/", "^/api/", "^/static/", "^/login$"] }
    - { origin: "https://api.shop.example" }        # every path
  exclude:
    - { path: "^/api/payments/", reason: "The payment provider did not agree" }
    - { path: "^/graphql$", operation: "^refund", reason: "Refunds go to the bank" }
  signIn: [login.idp.example]     # public addresses only
  localSignIn: [idp.internal]     # sign-in hosts on this machine or in a private network
  assets: [cdn.example]
  unlistedAssets: refuse     # ask: a person may add asset hosts during the run
  until: 2027-01-15T18:00:00Z
```

- `exclude` wins over `targets`. With `paths`, everything else on that origin is refused.
- `paths` are matched from the first character of the path on, so `/portal/` does not cover `/x/portal/`.
- Paths are compared in every form a server may read them, as the rules do. A request is in scope only if all forms are, and excluded if any form is.
- An exclusion needs a `path` or a `url`, which is matched against the whole address. It can also name a `method`, also when a header or field overrides the method. When several are given, all have to match. It holds for asset and sign-in hosts too.
- An exclusion by operation covers GraphQL operations and the fields they ask for, SOAP operations and JSON-RPC methods. At that address, a request that cannot be read, or that writes and names no operation, is refused as well, because it may be that operation. A value such as `action=host.delete` does not count as a name here. An operation in an exclusion therefore closes the whole address of an application that has one for everything. To leave out a single action, name it with `url`, or with a rule that refuses it.
- Scope holds during a sign-in and in a person's own window. The login page and its scripts must therefore be inside it, which `up` checks before it starts.
- Every log entry and context file names the scope by a hash of its content, so a reader can tell under which scope an exchange was sent.

A person can narrow the scope during a run, with more exclusions or an earlier end. The hash changes with it. An exchange keeps the hash of the scope it was sent under, and an approval given earlier does not hold outside the new scope.

### Exclusions from the model

WASMS records scope as well. An [Engagement](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/engagements.md) lists what one test covers, and a Target Scope's `excludes` lists what is dangerous in any test. Neither can be the limit of what the constructor sends:

- An Engagement selects Interactions. A route that nobody has mapped matches nothing, and those are the ones this tool looks for.
- Without `inScope` rules an Engagement covers everything. That is right for measuring coverage and wrong as a limit.
- A language model will write to the model. It could add a rule, change one or delete one.

The constructor therefore takes only refusals from the model:

| In WASMS | Here |
| --- | --- |
| `excludes` of a Target Scope | Refused, matched against the full URL |
| `outOfScope` with `urlPattern` | Refused, matched against the full URL and against the path |
| `outOfScope` with `targetScopeRefs` | Everything under the base URL of that Target Scope is refused |
| `outOfScope` with `groups`, `interfaceRefs` or `interactionRefs` | Resolved to the Interactions it covers. Requests that fit their method and path template, or their operation, are refused. |
| `inScope` | Refuses nothing. It decides which untested cells the agent works on. |

The exclusions are read once at startup, so an agent that edits the model during a run changes nothing. Between runs an exclusion could still disappear, and one that names a group does not reach routes that are not mapped yet. **Whatever the client ruled out belongs in the engagement scope.** An exclusion that cannot be translated stops the start and is named, so that it is not lost silently. That includes a group or reference for which the model has no Interaction.

`up --model <folder>` reads the exclusions and prints where they cover more or less than the model says. A WebSocket is refused whole, for example, because its messages are not told apart by name. Which Interactions a rule selects is decided as `scopeOf` in `@wasms/core` does, in a copy of its few lines until that package is published. With several Engagements, `--engagement` names the one that counts. Its dates are not used: the end of the test is `until`.

### Host groups

Each host falls into one of four groups:

| Group | Treatment | Captured |
| --- | --- | --- |
| **Target** | Scope, then the rules below | Yes |
| **Assets** (CDNs, fonts) | `GET` for scripts, source maps, styles, fonts and images, without the State's credentials | Scripts and source maps only |
| **Sign-in** (identity providers) | Open only while that State is signing in | No |
| **Everything else** | Refused, and listed, so that a person can see what is missing from the scope | No |

The proxy recognises an asset request by `Sec-Fetch-Dest`, which a page cannot forge. `send_request` cannot reach asset hosts, and the constructor fetches source maps itself. An unlisted host on plain HTTP is refused, because the header is missing there.

A page can put data into the address of an image, so an unlisted asset host is a way out for data. Local test applications allow unlisted hosts. Elsewhere, with `unlistedAssets: ask`, the first page load lists the hosts it wanted and the person accepts them on one card.

A target has a local address, or it says `public: true` and has a public one. The dialer refuses the other kind for each, so a name cannot lead from the internet into the tester's network, or the other way round.

With `upstreamProxy`, the dialer asks a proxy for the connection, and never connects past it. It looks the name up, checks the address, and gives the proxy that address. To look a name up at the proxy instead would hide the address from this check, and a second lookup here would leak the name and prove nothing about the first. So this needs `checksAddresses: true`, with which a person says that the proxy refuses the wrong addresses.

### Limits and the cache

The limits are for what the application has to work on: pages, calls and messages. Scripts, styles, fonts and images that a page loads as a part of itself are recognised by `Sec-Fetch-Dest`, or on plain HTTP by their file name, and do not count. A page can ask for any read of a target in this way, for example with an image. The rules still hold for it. `filesPerSecond` slows these files down, and is off by default.

A program that limits every request needs one limit for both. `limits.all` holds for the run and `limits.hosts` for each host, over all States. A page can have more files than a minute has room for, so files take at most three quarters of it, and other requests go first when both wait. Otherwise nothing else would get through until the page is complete.

A page is therefore not given up while its scripts wait for a limit. Steps in the browser and `crawl` wait for scripts, styles and the other requests of the page, and not for images and fonts. Otherwise a run at one request a second would take a page that draws itself for an empty one. A call still has to answer in time. `crawl` then keeps the address, and opens it again in the next call for as long as that brings new files.

The constructor also listens to the application. After a `429` it leaves that host alone for as long as `Retry-After` says. A `503` counts only with that header, or when it comes three times in a row, because it can be about a single request. The wait is at most an hour, so that a wrong header does not end the run.

The proxy keeps these files for each State and answers from there. It keeps a file by its name even when the application gives no lifetime, which a browser would not. A script or style without the name of a file is kept when the application calls it `public`. A sign-in empties the cache, and so does a person who hands the State back. Files are never shared between States, since a difference between two States is what the model is meant to show.

Pages that ask for news send the same write again and again. In the trial with Zabbix they used at least 88 of 150 writes. A write that a page sends while it is only being opened therefore counts once. It is recognised without its token and the number of the call. What is sent during a click always counts, so that pressing a button many times still reaches the limit. What a person sends in the window is never learned as such, but what the page was already known to repeat stays free meanwhile. A write that a page sends later, when the click is already answered, looks like one of its own.

A request can wait for a limit. The lent session, the pause, the end of the engagement and the read-only crawl are therefore checked again at the moment it is sent.

### Rules

For requests inside the scope, the first matching rule wins:

```yaml
name: shopfront
scope:
  targets: [{ origin: "http://127.0.0.1:8081" }]
  unlistedAssets: allow    # "ask" or "refuse" for anything but a test system

rules:
  - name: accounts stay open
    match: { writes: true, path: "/(users?|accounts?|members?|customers?|profiles?|me)(/[^/]+)?/([^/]*[-_])?(deactivate|disable|suspend|close)([-_/]|$)|/(?=[^/]*(deactivate|disable|suspend|close))[^/]*(user|account|member|customer|profile)" }
    then: ask
  - name: accounts stay open
    match: { writes: true, operation: "^(?=.*(deactivate|disable|suspend|close)).*(user|account|member|customer|profile)" }
    then: ask
  - name: no identity changes
    match: { identityChange: true }
    then: ask
  - name: cannot be read
    match: { kind: opaque }
    then: ask
  - name: keep sessions alive
    match: { signOut: true }
    then: ask
  - name: reads that look like actions
    match: { kind: read, path: "/(delete|remove|revoke|disable|reset|approve)(/|$)" }
    then: ask
  - name: destructive
    match: { kind: destructive }
    then: ask
  - name: other writes
    match: { writes: true }
    then: allow            # "ask" for anything but a test system
  - name: reads
    match: { kind: read }
    then: allow

limits: { perSecond: 20, perMinute: 600, total: 5000, writes: 300, codes: 5 }

states:
  - { name: Anonymous }
  - { name: Alice, signIn: form, secret: shop/alice }
  - { name: Bob, signIn: person }
  - name: Carol
    signIn: form
    secret: shop/carol
    code: { from: person, via: sms, channel: phone-1, validFor: 5m }
```

**How a request is classified**

- By method for REST and pages: `DELETE` is destructive, and `POST`, `PUT` and `PATCH` are writes. A method asked for by an override header or a `_method` field counts as well.
- A write is also destructive when its path, its operation, or a parameter such as `action` names a deletion: `/topics/5/destroy`, `bulkDelete`, `action=delete`. A `GET` with such a path stays a read, since it often shows a page that asks first. The rule *reads that look like actions* above covers it.
- By operation for GraphQL, using a parser: a query is a read even though it is a `POST`, and a mutation is a write. Every operation in a batch counts, and the strictest result applies. Queries sent in a `GET` are parsed the same way.
- `PROPFIND`, `REPORT` and `SEARCH` of WebDAV are reads, as their standards define them.
- SOAP and JSON-RPC calls are writes, because nothing but their name says what they do. `reads` in the engagement names the ones that only read, by path and operation, and does the same for ordinary requests such as a long poll sent as a `POST`. They are then reads everywhere: for the rules, for the limit of writes, and for a State that a crawl keeps read-only. A request stays a write if any operation in it does not match, if it names a deletion or a sign-out, if it asks for another method, or if it cannot be read.
- Each WebSocket message the client sends is classified like a request body.
- Socket.IO is read on its usual path only: connecting, pings and joining are reads, and an event is a write with the name of the event as its operation. Refusing those packets made pages reconnect again and again.
- A body is parsed by its content as well as its `Content-Type`, since some servers accept JSON sent as `text/plain`.
- A request is **opaque** when the rules cannot tell what it does: a body that does not parse or exceeds the size limit, a persisted GraphQL query sent only as a hash, or a binary message. It has its own kind so that `other writes: allow` does not let it through.
- `signOut` matches requests that look like a sign-out, in whatever form: `/logout`, `DELETE /api/session`, `POST /oauth/revoke`, `/connect/endsession`, `action=logout`, or a GraphQL or JSON-RPC operation such as `signOut` or `deleteSession`. A rule for the path `/logout` alone let `DELETE /api/session` through. It goes by names, so a sign-out with a name of its own still needs a `path` or `operation`.
- `bodyField` matches a member name at any depth in JSON, form, GraphQL variables, inline arguments and input objects. It also matches a harmless member of the same name, such as `role` in the messages of a chat. Approving it once with `--always` allows that path from then on.
- `identityChange` matches a write that looks like a change of an account, of how somebody signs in, or of what they may do. See [Changes of identity](#changes-of-identity). *accounts stay open* stands before it, and looks at paths and operations for `deactivateUser` and the like, which name no deletion. It goes by common names. An application with names of its own needs rules of its own.
- The model's `safety` value can make a request stricter and never more permissive, since the agent writes the model.

#### Changes of identity

A write is a change of identity when a field, its path or its operation says so. The names are in `src/identity.ts` and nowhere else. A read never is one, and neither is what `reads` in the engagement calls a read.

| By | Names | Examples |
| --- | --- | --- |
| Field: a credential | `password`, `passwd`, `pwd`, `newPassword`, `oldPassword`, `currentPassword`, `confirmPassword`, `passwordConfirm`, `passwordConfirmation`, `password1`, `password2`, `plainPassword`, `userPassword`, `passwordHash`, `hashedPassword`, `email`, `emailAddress`, `newEmail`, `userEmail` | `{"newPassword": "..."}` |
| Field: a privilege | `role`, `roles`, `roleId`, `roleIds`, `roleName`, `userRole`, `userRoles`, `accessLevel`, `admin`, `isAdmin`, `administrator`, `isAdministrator`, `superuser`, `isSuperuser`, `superAdmin`, `isSuperAdmin`, `isStaff`, `permission`, `permissions`, `privilege`, `privileges`, `authorities`, and every flag that begins with `can` and a new word | `{"admin": true}`, `canManage`, `can_invite` |
| Field: a membership | `group`, `groups`, `userGroup`, `userGroups`, `memberOf`, `membership`, `memberships` | `{"groups": ["staff"]}` |
| Field: a second factor | `mfaSecret`, `totpSecret`, `otpSecret`, `twoFactorSecret`, `mfaEnabled`, `totpEnabled`, `twoFactorEnabled`, `recoveryCodes`, `backupCodes` | |
| Path or operation | the words `role`, `password`, `permission`, `privilege`, `mfa`, `2fa`, `totp`, `two-factor`, `api-token`, `api-key` and `personal-access-token` | `POST /users/5/role`, `changePassword`, `/users/api-tokens` |
| Path | anything below `/admin/users`, and `/users`, `/users/{id}`, `/members` or `/members/{id}` at its end | `POST /api/admin/users`, `PUT /api/users/7` |
| Operation | one that makes or changes a user, a member or an account | `createUser`, `user.update` |

- **Whole names.** A field counts by its whole name, whatever its case and with `_`, `-` or a space in it: `is_admin`, `isAdmin` and `Is-Admin` are one name. `rolePlay`, `emailTemplate` and `cancel` are other names and do not count. `user[role]` and `user.role` count by each of their parts. In a path a word counts where a name begins, so `/recipes/casserole` does not.
- **Every body that can be read.** JSON, forms, multipart field names, XML, GraphQL arguments and variables, and the query string of a write. JSON is searched 40 levels deep. What is deeper is opaque, and *cannot be read* holds it.
- **A password or an address is always one.** A change of either can take an account over, also one's own. `PATCH /me` with `{"email": ...}` is held like `PUT /users/7`.
- **One's own account otherwise is not.** `/me`, `/profile`, `/users/me`, `/users/self` and `/users/current` say whose account it is, so a write there counts only by its fields, and a new display name passes. `/users/7` does not say whose it is, and a `PUT` usually sends the whole account with its privileges, so every write there counts.
- **A sign-in outside `sign_in` is held.** While a State signs in with the `sign_in` tool, what carries its credentials is excused from the rules as before. At any other time a request with a password is held, also at the address where a State signs in: nothing says that the password is only checked, and a second sign-in would replace the session of a State that is signed in.
- **Too many prompts.** `email` and `group` are also fields of ordinary records, such as a contact. Approving such a request with *Always allow* adds a rule for its path before this one. Leaving the field list to a rule of one's own works too: `bodyField`, `path` and `operation` still match as before.

`check_rules` names what made a request one. In the trial with Mealie the old list of fields let `PUT /api/users/{id}` through, which carries `admin` and `canManage`, and `POST /api/admin/users` without a body looked like any other write.

**Protections** are switches that belong to the operator: `approvals`, `signOut` and `readOnlyCrawl`. Most runs are against isolated test systems, where a delete costs nothing and a person who has to approve it costs time. Without `approvals`, an `ask` counts as `allow`, and the log keeps the rule. The scope, `refuse` rules and limits are no protections in this sense and cannot be switched. The agent cannot change them either.

**During a crawl** the State is read-only, unless `readOnlyCrawl` is off. The crawl then also leaves out addresses such as `?action=host.delete` that only scripts name, because a `GET` may carry them out. It opens one when a page links to it. The proxy never sees a route behind `#`, so `crawl` checks the exclusions and the rules for it before it opens one. The one exception is its token refresh request, because refusing that would end the session.

Cloud metadata addresses are always refused, including their IPv6-mapped forms. Private addresses are refused unless they are listed as targets or under `localSignIn`, and those hosts are refused at any other address. Event streams and large downloads pass through without being buffered, and only their beginning is kept.

### Approvals

A request that matches `ask` is held for up to 8 seconds if a person is watching, then refused with a message naming the rule. The request stays on the web page. Holding it for minutes would run into the timeouts of pages and MCP clients.

- **After approval,** the agent sees it in `status` and tries again. For a direct request that means sending it again. For a click in the browser it means repeating the step, since the page has already shown an error.
- **What an approval covers:** State, method, address with its query, operation, body and unusual headers, with values. Fields that change on every request (CSRF tokens, idempotency keys, timestamps, signatures) are left out by name. Approving `role: editor` therefore does not approve `role: admin`. A body that servers could read in different ways, for example JSON with the same member twice, counts byte for byte. One that is too large to show cannot be approved.
- **When nobody is there,** the run either carries on and leaves the request in the queue (the default), or pauses.

The page groups similar requests into one card. The choices are *allow once*, *allow for this run*, *always allow* and *refuse*. None of them reaches beyond the scope. *Always allow* makes a rule from the method, host, port, path and operation. A rule cannot hold values, so the page shows its text and says that it covers every State, query and body. It is not offered for a request that cannot be read. The Orchestrator checks an *always allow* rule against the engagement again before storing it, since the engagement may have changed.

## Working with a person

### Requests to the person

Some steps need a person: a code sent by SMS, a push notification, a CAPTCHA, an approval. All of them use one mechanism, a **person request**, so the web page, the terminal and an extension can all answer them.

| Kind | Example | The person gives |
| --- | --- | --- |
| `code` | SMS, email or voice code | A value |
| `act` | Approve a push, solve a CAPTCHA, touch a security key | "Done", after doing it |
| `sign-in` | SSO | "Done", after signing in in the State's window |
| `decide` | An approval, a host to add | A choice |

Each request names the State, the host, the reason, when it expires, and who raised it (the constructor or the agent).

**A person request blocks its State and nothing else.** The tool that raised it returns `waiting` with the request's id straight away. The agent goes on with other States, analysis or mapping, and sees the answer in `status`. When nothing else is left, `wait` returns on an answer or after 45 seconds, so that no MCP call runs into a client's timeout. If nobody answers, the State is marked unavailable and its untested cells are reported as blocked.

### SMS codes

A code expires within minutes, costs money to send, and can lock the account when requested too often. The order of steps follows from that:

1. The agent calls `sign_in` for Carol.
2. The constructor asks the person: *Ready to receive an SMS for Carol on phone-1?* Nothing has been sent to the application yet.
3. The person confirms. The constructor locks the State, fills in the user name and password, and the application sends the SMS.
4. The person types the code. The request shows the time left.
5. The constructor puts the code into the field, submits it, checks the session and releases the State.

A wrong or expired code gets one more try. Only the person can ask for the message to be sent again.

**Fewer codes**

- Sessions are saved in the run folder, readable only by their owner, and reused after a restart. The constructor ticks "remember this device" where the page offers it.
- A State that needs a person is never signed in again automatically. When its session expires, that becomes a person request.
- `limits.codes` caps the messages per State in a run.
- States that share a `channel` sign in one at a time, so a code cannot be given to the wrong one.

**Codes in the middle of a flow.** A payment or a password change may ask for a code too. The agent calls `ask_person` with the field's reference. The value goes into that field on that page, and the agent is told only that it was filled in. Because a misled agent could use this to collect codes, the request shows the real host and a picture of the page, marks the agent's reason as the agent's words, and works only on target and sign-in hosts.

**Other sources later.** The constructor asks a *code source* for a code, giving the State, the channel and the time the message was triggered. `totp` and `person` come first. An SMS gateway with test numbers, or a mailbox reader, can be added as another source with no change to sign-in. A gateway must ignore messages older than the trigger. Some applications refuse virtual numbers, so `person` stays available.

### Who has a State

Two parties using one session interfere with each other: one signs out, uses up a CSRF token or changes data while the other is watching. Each State therefore has one owner at a time: the **agent**, a **person**, a **sign-in** or the **engine**, which borrows a session for a scan.

- A person takes a State over from the web page. The agent's calls for it return `busy`, and it works with other States.
- During a sign-in, all agent calls for that State are refused. Otherwise a misled agent could send requests while the rules for that State are relaxed.
- While a session is [lent](#lending-a-session), the agent's calls for that State return `busy`.
- When the person hands the State back, the constructor checks the session and tells the agent which requests the person made, since data may have changed.
- When the agent asks for something that has to be done on a page, such as a CAPTCHA, the person can open that page in the window. Their answer hands the State back.
- When the person quits the browser, a State they had taken over is handed back. A request from the agent stays open, since the window can be shown again.

People should test with accounts of their own. Some applications allow one session per account, and an account's data changes under both testers. If an account is shared, the person takes the State over first.

### Testing side by side

| The person works in | Session | How their traffic is captured | Rules |
| --- | --- | --- | --- |
| The State's own browser window | The State's | By the proxy | Scope and address checks hold. `ask` counts as approved and is logged, because a person is acting. |
| Their own browser, through Burp | Their own | The person picks exchanges and suggests what they show | None. The person is responsible for their own requests. |
| Any tool, imported afterwards | Their own | HAR or Burp export | None |

The State's own window needs no extension and comes first. A State moves into it the first time a person needs it, and stays there. Its cookies, `localStorage` and `sessionStorage` move along, and the page is loaded again at its address, unless a rule would hold that request back. A rule that says `refuse` still refuses there.

**Suggestions from Burp.** Burp traffic does not map to a model by itself, because the meaning of a request needs context. The person therefore selects one or more exchanges, says what they show (an Interface, an Interaction, an Observation, the steps of a Workflow, "not sure"), and adds what the traffic cannot show: which State sent it, what the response means, and whether the request was modified. The suggestion waits in a queue in the WASMS store. A language model or a person processes it into model changes. The queue is part of [WASMS M8](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/notes/plan-0.6.md) and works without the constructor.

Nothing enters the model because it passed through Burp. A payload from Intruder or a tampered request from Repeater is there only if the person selected it, and it is marked as modified.

**What the constructor adds.** Its agent reads the queue through `wasms mcp`, as one more source of work. It can do what a processor without traffic cannot:

- send the suggested request as the other States, under the rules above, and record what each one gets;
- repeat a suggested Workflow in the browser;
- turn a "follow up" suggestion into a lead and settle it.

It does not resend a request marked as modified, since attack payloads are out of scope here. It sends the ordinary form of the request, or leaves the item to a person.

| | Suggestion | Lead |
| --- | --- | --- |
| Comes with evidence | Yes, the selected exchanges | Not necessarily |
| Needs | Interpretation | A request that confirms or refutes it |
| Kept in | The WASMS store | The run folder, until WASMS has `record_gap` |

The person also sees the agent's open leads on the web page and can take one.

### Which extension

| | Burp extension | Browser extension |
| --- | --- | --- |
| Full requests and responses | Yes | Only with developer tools open or the debugger permission |
| Can suggest model objects from traffic | Yes | Only from what it can capture |
| Can hand over a session | Cookies and headers | Also `localStorage` and `sessionStorage` |
| Can point at an element, a listener or a script position | No | Yes |
| Can answer `code` requests | Yes | Yes |

**The Burp extension comes first.** Testers already work in Burp, and it sees complete traffic. It is the WASMS M8 extension (decided 2026-12-27), lives in the WASMS repository, and sends its suggestions there. A connection to the constructor is optional and can come later. It would show leads and answer `code` requests, which the web page does as well.

**The browser extension comes later, for handing over sessions.** The person signs in with their own browser, passkey and password manager, and the extension passes the session for the target hosts to a State. Playwright's own `storageState` leaves out `sessionStorage`, where some sign-in libraries keep tokens. Sessions bound to a device will not transfer. Its token stays in the extension's background part, out of reach of the pages being tested.

Until M8 exists, a person can save selected items from Burp and hand the file to the agent with a note. `wasms import burp` drafts the model from it.

## Signing in

| Way | How |
| --- | --- |
| **Form** | The constructor fills in the login form from a stored secret. A second factor comes from a code source: TOTP from a stored seed, or a person for SMS and email. |
| **Static** | An API key, bearer token or basic credential is added to each request of that State. |
| **Computed** | HMAC signatures and WS-Security digests, using the recipe in the WASMS model and `computeValue` from `@wasms/core`. |
| **Person** | For SSO, push approval and CAPTCHA. The person signs in to that State's browser context, and the agent continues with the session. |

A form sign-in begins once the scripts of the login page have run and the page has stopped loading, since an application may empty the fields when its scripts take the form over.

During a sign-in, the rules are relaxed only for the requests of the sign-in itself on target hosts, so the password rule does not block the login.

A form sign-in counts as done when the login form, and the code field if there is one, are gone. An error page has neither, so a page that the server sends in answer with a status of 400 or more is a failure, unless `checkUrl` answers with 2xx. `checkUrl` is not asked otherwise, because a request beside a page that works can use up a session that changes with every answer. An error page with status 200 still passes, so the agent is told that success is assumed.

*Person* sign-in needs a browser the person can see. On a machine with a display that is an ordinary window, which is what is built. It works like this:

1. The agent or the person asks for the sign-in. If `checkUrl` says that the session is still good, the agent gets it without a question.
2. A window opens without the old session, at `loginUrl`. The sign-in hosts are open for this State, and the agent's calls for it return `busy`.
3. The person signs in and says so. The constructor asks `checkUrl`. If that fails, or there is none and the window still shows a sign-in host, the person is asked again.
4. The agent goes on in the same window. Moving the session to another browser could end it, since some applications tie it to one.

The request lists the hosts that were blocked during the sign-in, because a login page that misses one often shows nothing about it. They can only be added in the engagement scope.

On a server without one, the web page can show the context's screen and pass on clicks and typing. That does not support passkeys or security keys.

Some applications send a token as a header and keep it in storage or only in memory. The proxy has seen that header on the page's own requests, so it adds the latest value to direct requests of the same State. Only values sent by the browser are used, and only for the origin they were sent to. A token the agent typed into `send_request` is never picked up.

Direct requests for one State run one at a time. If an application replaces the session cookie on every response with no grace period, a request from the page can still overtake a direct one. A resulting 401 is retried once after the session is checked, for reads only.

### Secrets

A State names its secret by a handle such as `shop/alice`, the form WASMS uses for `$secrets`. The constructor asks a **secret provider** for the value.

| Provider | Used |
| --- | --- |
| `secrets.yaml` beside the configuration, readable only by its owner and outside the repository | Alone |
| A loopback address with a token, both given in the configuration. Not built yet. | Under the Orchestrator, which can put any vault behind it |

- **Fetched when needed.** A form sign-in fetches its secret when it starts, after the person has said they are ready for a code, and drops it when it ends. A `static` State fetches its secret for the first request that is allowed to go out, and keeps it in memory until the run stops. A computed State will do the same. If the secret cannot be fetched, the request is refused, and the next one tries again.
- **Checked early.** At startup the constructor asks only whether each handle exists, so a missing one shows before the run and not in the middle. For `secrets.yaml` this means reading the file once and keeping nothing of it.
- **Only what the configuration names.** The provider is asked only for handles that a State in the configuration lists. A computed sign-in follows a recipe from the model, which a language model may have written. That recipe can use only the secrets of its own State. The check is built and tested; the recipes are not built.
- **Logged without the value:** the handle, the State, the time and what it was for. Refusals and failures are logged too.
- **Errors do not quote it.** The agent sees why a sign-in failed. A YAML parser quotes the line it stumbles over, so the constructor gives only the line number. An unexpected error from a provider is reported without its text.

### Lending a session

`http-engine` cannot sign in through SSO, a second factor or a CAPTCHA. The constructor can, and lends it the session. The operator interface offers this. No MCP tool and no helper token can reach it, because a session is a credential.

| Lent | From |
| --- | --- |
| Cookies of target hosts, with domain, path, expiry, `Secure`, `HttpOnly` and `SameSite` | The browser context |
| Headers by origin, such as `Authorization` | The last value the browser sent. Headers other than `Authorization` are named in the State's `lend` setting, such as an anti-CSRF header. |
| Chosen values from `localStorage` and `sessionStorage` | The page, by the names in `lend` |
| The browser's `User-Agent`, and when the session was signed in and last checked | The constructor |

Cookies of identity providers are never lent. They would open the person's other applications too. A cookie for a parent domain that a target and a sign-in host share cannot be told apart from one, so it is left out and named in the answer, unless the State lists it under `lend`.

**One party uses a session at a time.** An application that replaces its cookie or refresh token on use would otherwise end one party's session whenever the other sent a request. The steps are:

1. The Orchestrator asks to borrow Bob. If a person or a sign-in has the State, the answer is `busy`.
2. The constructor makes the engine the owner and lets the agent's running call finish. It holds back new requests of the State's pages, waits for the running ones, and moves the pages to a blank page. The order matters: an answer lost on the way can hold the next value of a session that changes with each one. If the State has a `checkUrl`, the session is checked. A State without a good session signs in now. The answer holds the session and an id for the loan. From then on the proxy lets nothing of this State out, not even from a worker.
3. The Orchestrator fills the engine's session slot. The engine's traffic does not pass through this proxy. It has its own scope check, generated from the same engagement.
4. When the engine reports `slot_auth_expired`, the Orchestrator asks for a renewal. The constructor signs in again and returns the new session under the same loan. A State that needs a person raises a person request, and only that slot waits. Limits on codes still apply.
5. The Orchestrator returns the State with the engine's current cookies and headers. The constructor accepts values for target hosts only, checks the session, and gives the State back to the agent. If no values come back, the session as it was lent is tried. If the check fails, or there is neither a check nor values, the State has to sign in again.

A loan runs out unless the Orchestrator renews it, so a crash does not hold the State. The engine may still be using a session whose loan ran out, so the State gives that session up and signs in again. The saved session is deleted while it is lent, for the same reason. Each loan, renewal and return is logged without values.

Where the client provides enough accounts, a State used only for scans is simpler. The agent never works as that State, and nothing has to be handed back and forth. Lending from a State the agent uses is for accounts that cannot be duplicated.

**Before a real session is lent,** two open faults in the engine need fixing. With redirects turned on it follows them out of a job's scope ([#2](https://github.com/ryarmst/The-Orchestrator/issues/2)), and it keeps session values in plain text after a job ends ([#9](https://github.com/ryarmst/The-Orchestrator/issues/9)).

Two limits remain. A session tied to a device or to the browser's TLS connection fails outside the browser, and the check after borrowing shows it. The engine cannot report its current cookies yet ([#18](https://github.com/ryarmst/The-Orchestrator/issues/18)), and until it can, a rotating session costs one new sign-in per loan.

Pausing the run does not reach the engine, since its traffic does not pass through this proxy. A session can be returned with its values during a pause, and is then not checked. Without values it has to wait, because the check is a request. The page says so while a session is lent.

A session that a person signed in is lent in the same way. Borrowing or renewing it raises a person request, and the loan has the status `waiting` until the person has signed in.

### What the agent can see

Tools take the name of a State. None of them hands out a stored secret or a session.

This does not keep test credentials from the model. WASMS stores evidence as captured ([ADR 0022](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/decisions/0022-evidence-redaction-optional.md)), so a recorded sign-in request contains the test password and any code, and `get_evidence` returns it. Use accounts made for testing. Traffic to identity providers is never captured, which keeps a person's own SSO password out.

## Leads

A **lead** is something that may exist and has not been confirmed. Every way of discovering things produces leads, and ordinary requests through the proxy confirm them.

| Field | Holds |
| --- | --- |
| What | A route, operation, parameter, field or client-side route, with the method, path template and body fields if known |
| Where from | Script and position, response, document, source file, person or guess |
| Which States | The States that received the script or response it came from |
| Status | `open`, `confirmed`, `refuted`, `blocked` (by a rule, a missing person or the scope) or `skipped`, with the exchange or rule that decided it |

**When a lead enters the model.** A lead with a method and a path can become an Interaction at once, with `origin: inferred` and no Observations. WASMS accepts this today and `matrix` shows it as `UNTESTED` for every State. That fits a `DELETE` in an administrator's script, which should be on the map and should not be sent. A bare path or a guess stays a lead until a request answers.

A refused request says little about whether the route exists. A 403 or 401 confirms a route only if a made-up path beside it gets a different answer. `send_request` makes that comparison for a `GET` that names its lead. A success that is an HTML page confirms no request, since many single-page applications answer every path with one.

### Reading scripts

1. **Collect.** Every script the browser loads is saved under the hash of its content, with its URL and the States that received it. Scripts that stand in a page, in an attribute or in JSON are taken from the recorded answers. Pages of one kind differ in ids and tokens, so each such script counts once. Source maps and scripts that are named but not loaded are fetched through the proxy under the same rules.
2. **Extract.** Code parses each script and finds requests, uploads, pages that a script opens, GraphQL documents, client-side routes, WebSocket and event stream addresses, storage keys, `postMessage` listeners and DOM sinks. It works offline and does not use a model.
   Classic scripts share their global names, as they do in a browser. Address objects and helpers that build a query are followed, so that `/index.php?action=order.edit` keeps the value that chooses the operation.
3. **Interpret.** The agent gets the unresolved places as short excerpts, for example a request function whose base path comes from a variable. It never needs a whole bundle in its context.
4. **Compare.** Fields that a script sends and no recorded request contains are leads for parameters. Showing which functions never ran, as a hint at what to try next, is not built.

Client-side facts go to the `client` block that a WASMS `document` Interface already has: routes, storage, message listeners, sinks and bundles.

**Precautions**

- The extractor never runs a script, and stops on size and time limits.
- File names in a source map are treated as text and never used as paths on disk.
- A key found in a script is reported and never used.
- Fetching an administrator's script as another State is an ordinary read, and the result is worth recording as an Observation.

### Other sources of leads

- **Responses:** links, forms, elements that send a request through Rails, Turbo, Unpoly or htmx attributes, ids that fit another path, and hosts.
- **Documents:** `robots.txt`, the sitemap, OpenAPI, WSDL, and GraphQL introspection if the server answers it.
- **Source code:** the agent reads it and records routes as leads. Comparing them with confirmed Interactions shows which code is exposed.
- **A person,** through the web page or a "follow up" suggestion.
- **A wordlist,** off by default. Heavier guessing belongs to `http-engine`.

## Tools

| Tool | Does |
| --- | --- |
| `guide` | Returns the agent guide. Most harnesses do not show a server's prompts to the model. |
| `status` | States with owner and session, person requests, remaining limits, refused and approved requests, counts of leads, traffic not yet saved |
| `sign_in` | Signs a State in, or returns `waiting` with a person request |
| `ask_person` | Raises a `code` or `act` request for a field or page of a State |
| `wait` | Returns when a person answered or decided something or a sign-in ended, or after at most 45 seconds |
| `browser_*` | Navigate, go back, snapshot, click, type, fill a form, select, press a key, wait. Nine small tools on stable Playwright, each with a `state` argument. |
| `send_request` | Sends one request as a State: method, URL, headers and body. The State's cookies and tokens are added. |
| `send_message` | Opens a WebSocket as a State, sends messages one after another, returns what passed, and closes it. It connects through the relay, so the scope, the rules, the limits and the recording are those of a page's messages. It stops at the first message that is refused. |
| `crawl` | Visits links as a State within a page limit, without a model |
| `analyze` | Extracts leads from the collected scripts and responses. Files are for the command below only, so the agent cannot name one. |
| `leads` | Lists, adds and settles leads |
| `save_capture` | Writes the traffic since the last save to HAR files, one for each State, and returns counts and the file names |
| `check_rules` | Says what the rules would do with a request, without sending it. For a write without a body it says that rules about fields may decide otherwise. |

A browser tool answers once the page has come to rest: no request has been open for 300 ms, within 3 seconds. Two things are waited for besides, since applications that run in the browser do them late:

- **What a step asks for after a delay.** A click, a typed text, a chosen option or a key often starts a timer, for example to wait until the typing ends, and the request follows when it runs. The timers of at most a second that the page sets while it handles the step are waited for. A timer that it sets at any other time is not, so a page that ticks does not slow a step down, and a step that causes nothing costs one question to the page.
- **A page that draws itself after it has loaded.** `browser_navigate` and `browser_back` wait while the document has no text, field or picture. A page that is still empty after 3 seconds says so in the answer, with `browser_wait` as the next step.

There are no tools for running code in a page, changing cookies or storage, or rewriting routes.

Extraction also runs without a browser or an agent:

```bash
wasms-constructor analyze capture.har --out leads/
```

Results are short. Page, script and response text is returned between randomly named markers and described as data, as `wasms mcp` does. This lowers the risk of planted instructions and does not remove it, so the rules above must hold even when the agent has been misled.

## How a model gets built

1. **Prepare.** The person gives the URL, the test accounts and, if they exist, the source or an API description. They sign in the States that need them, while they are present. The agent imports the description and reads the source for leads.
2. **Crawl.** Code follows links and safe navigation as each State. It samples a few pages per URL pattern. It clicks no buttons and submits no forms.
3. **Import and map.** The agent saves the capture, gives it to `wasms mcp`, decides how the traffic maps to the model, and fixes what the checks report.
4. **Analyse.** The agent runs `analyze` and resolves the unclear places.
5. **Explore.** The agent uses the browser for what a crawler cannot finish: forms, checkouts, multi-step flows. It follows open leads, and processes suggestions from the person.
6. **Compare States.** For each Interaction, the agent sends one ordinary request as every State that has not tried it, using values already recorded. Writes follow the rules above.
7. **Repeat** from step 3 until several rounds add nothing, or a limit is reached.
8. **Report** the open and blocked leads, what was never reached, which requests were refused, and which writes were sent, so a person can clean up.

A run on an existing model starts at step 4 or 5. Each exchange records how it was found: crawled, clicked, taken from the source or an API description, taken from a script, guessed, or made by a person. A reader can then judge how complete the model is.

## What is recorded

Each run has a folder:

- **HAR files**, one per State and save, holding target traffic only. Bodies are complete, because WASMS has its own rule for trimming them that keeps the original size and hash.
- **A context file beside each HAR file**, one line per entry: State, who sent it (the agent, the crawler or a person in the State's window), how it was found, and the script position. It is separate because WASMS hashes every field of a HAR entry except its timing. A State field inside the entry gave the same exchange a different hash for each State.
- **Scripts and source maps**, named by the hash of their content, with an index.
- **Leads**, one JSON line per change.
- **A log**, one JSON line per tool call, decision, approval, person request, sign-in and request, joined by an id. It refers to exchanges by hash and does not copy them. The value of a code is not logged.

HAR has no place for WebSocket messages. The constructor saves them as Chrome's developer tools do: the request that opened the connection is an entry with the messages in `_webSocketMessages`, without those that a rule refused. A connection that stays open is saved again when it carried more, with the new messages only. Between two saves, at most 2,000 messages and 4 MB of one connection are kept, and 64 KB of one message. The WASMS importer makes an Interaction for each kind of message. The log has the messages as well.

## What it needs from WASMS

| Needed | State in WASMS | Until then |
| --- | --- | --- |
| Query tools, `render_request` | Done (L1) | |
| HAR, Burp and OpenAPI import | Done, as commands and as `ingest_capture` | |
| State from the context file | Done. The importer reads the State of each entry from it. | |
| Sender and discovery method from the context file | **Missing.** The importer reads only the State. | The context file stays in the run folder |
| Script bodies kept and hashed by content | **Missing, and not in the plan** | Kept in the run folder |
| A link from a script position to an Interaction | **Missing.** `client.calls` can name only an Interface. | `provenance.sourceRef` on the Interaction |
| A Workflow step that asks the tester for a value | **Partly there.** Observations can say a value is `external` ("supplied by the tester at run time, e.g. an OTP"), but a Workflow step's bindings cannot. | The sign-in recipe stays in `engagement.yaml` |
| The suggestion queue, with tools to list, claim and settle suggestions | Planned with M8 and L2, not started | The State's own window, or a file of selected Burp items |
| `propose_changes` | Done (L2) | |
| `ingest_capture`, `map_traffic`, the mapping checks | Done (L3) | |
| `gaps`, `record_gap`, how an Interaction was found | L4, not started | Leads stay in the run folder |
| Engagements, `excludes` and `scopeOf` | Done | |
| `@wasms/core` and `@wasms/materialize` as packages | Private, not published. **First in order,** because computed sign-in waits for it. | No computed sign-in. The selection of Interactions by an Engagement is copied here. |
| Computation steps in Workflows ([ADR 0028](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/decisions/0028-computation-steps.md)) | Done in the model. WASMS does not run Workflows. | Computed sign-in here has to run them, for example to decode a token taken from a page |

With L1 to L3 of WASMS done, an agent can map what it captured. Discovery beyond the crawl would gain from moving `record_gap` forward from L4.

Two rows are in no plan: sender and discovery method on import, and script bodies by hash. They change WASMS, so each needs [an issue on the Orchestrator's board](https://github.com/ryarmst/The-Orchestrator/blob/main/CONTRIBUTING.md) first.

## Phases

| Phase | Delivers | Done when |
| --- | --- | --- |
| **C1 Reach** | Proxy, dialer and relay with rules and limits, browser contexts, form and static sign-in, State ownership, `browser_*`, `send_request`, `save_capture`, `status`, the log. Scripts, script positions and the context file are captured from the start, since they cannot be added to old captures. Codes are answered with a terminal command. `ask` means refuse. Local test applications only. | The nine kinds of request, WebRTC, a refused WebSocket message, an oversized body and a refused address are automated tests, and all are stopped. An agent maps shopfront and finds at least the 24 of 29 API items the December browser run found. |
| **C2 Cover** | `crawl`, `analyze`, `leads`, computed sign-in, the agent guide | Signed ledgerline requests succeed. The share of the API items missed in December that `analyze` finds is measured. |
| **C3 Oversee** | See the steps below. **Required before any target that is not a local test application.** | The tests listed below pass. |
| **C4 Join** | The agent works through the WASMS suggestion queue. Optionally, the connection from the Burp extension for leads and codes. | A person suggests an Interaction from Burp. The agent adds it to the model, tries it as every other State, and the suggestion links to the result. |
| **C5 Loop** | The full loop with WASMS L3 and L4 | An agent maps shopfront, bookhive and ledgerline from a URL and test accounts with no generator script and no person, scored against the December runs |
| **Later** | Browser extension, SMS gateway, streamed sign-in, unattended runs with a cheaper model for routine steps | |

**C1 on 2026-12-27:** everything it delivers is built, and the refusals in the first half of its exit test are automated in `test/fence.test.ts` and pass on both Chromium builds. The shopfront run is still to do, since that application was not available where C1 was built.

**C3 in steps.** Each one is useful without the next.

| Step | Delivers | Tested by |
| --- | --- | --- |
| 1. Scope | The separate scope check, exclusions from the model, the configuration on standard input | An *allow* rule placed first does not reach an excluded path, in any spelling. A model that names another host or drops its rules opens nothing. |
| 2. Secrets | The provider interface, with the file as the first provider | No value is read before the State signs in. A recipe that names another State's secret is refused. |
| 3. Operator interface | Approvals, person requests, pause, stop and log, with the web page | A test application that sends codes blocks only its own State while others continue. |
| 4. Lending | Borrow, renew and return, for form sign-in | A small stand-in for the engine uses a session whose cookie changes on every response, lets it expire, gets a new one and returns it. The agent and helper tokens cannot borrow. |
| 5. The person's window | SSO, push approval and CAPTCHA, and lending those sessions | A person signs in through a test identity provider, and its cookies are not lent. |
| 6. Container | The setup that closes other routes for the agent | From inside, a direct request to the application, a proxy port and the operator interface all fail. |

Steps 1 and 2 come first because the later ones build on the configuration. The exit test of #18, a real scan that survives an expired browser session, needs the Orchestrator and the engine and is run there.

C1 comes before the web page because it answers the main question soonest: whether these tools produce better models than an agent with a browser and scripts. C4 and C5 do not depend on each other. C4 needs the WASMS suggestion queue and L2, and little new code here. It can be tested with suggestions added by hand before the Burp extension exists.

**C3 on 2026-12-28:** all six steps are built. `test/scope.test.ts`, `test/secrets.test.ts`, `test/approvals.test.ts`, `test/operator.test.ts`, `test/loans.test.ts`, `test/window.test.ts` and `test/container.test.ts` are their tests. Lending was tested with a stand-in, not with the engine itself. The person's window was tested with a small stand-in for an identity provider, on a virtual display, and not with a real one. The container was tested with Docker on Linux, and with Claude Code in it against a stand-in for the model's API. The provider that the Orchestrator will use is not started. Targets with public addresses are possible since 2026-12-29, but none was tried.

**C2 on 2026-12-28:** `crawl`, `analyze`, `leads` and the agent guide are built. Neither half of the exit test is done: computed sign-in waits for the `@wasms` packages, and the three December applications were not available. `analyze` was measured on published front ends instead:

| Front end | Requests written plainly in the bundle | Found with method and path |
| --- | --- | --- |
| Flowise | 225 | 222 |
| n8n | 529 | 517 |

The count of plain requests comes from a text search, so it leaves out what only following the code can find. On Verdaccio 6.11.6, run locally with no packages in it, a crawl saw 1 API request and `analyze` found 13 and 10 client-side routes. The December measurement is still worth doing, since these front ends were also used to tune the extractor.

## Risks

| Risk | Handling |
| --- | --- |
| A page, script or response tells the agent to do something | Rules in the proxy, no other route out, text marked as data |
| A misled agent asks the person for a code it should not have | The request shows the real host and page, the value goes only into that field, and the agent never sees it |
| Another website open in the person's browser calls the operator interface | Loopback only, tokens, and checks of `Host` and `Origin`, as `wasms serve` does |
| Too many codes lock an account | A limit per State, no automatic sign-in or resend, saved sessions |
| The person and the agent disturb each other | One owner per State, separate accounts, a summary at hand-back |
| Tampered requests from a person enter the model | Only selected exchanges are suggested, and modified ones are marked |
| The model misses what a person saw and did not suggest | Leads and untested cells show the gaps. WASMS M8 has an optional background capture for later. |
| The scope here, in WASMS and in the engine drift apart | One engagement scope generates the constructor's and the engine's. WASMS only takes away. |
| The agent edits the model to reach more | Only refusals are taken from the model, once at startup. Client limits are kept in the engagement scope. |
| A lent session is used by two parties, or lost with a crash | One owner per State, and a loan that runs out |
| Saved sessions are stolen from the run folder | Owner-only file permissions, test accounts, deletion at the end of the engagement |
| Writes damage test data | Write limit, rules on body fields, a list of writes at the end |
| Scripts yield many leads that lead nowhere | Leads stay out of the model until they have a method and path, and following them has its own limit |
| The proxy changes how the application behaves, because its TLS and HTTP/2 differ from Chrome's | A site that blocks automated clients may refuse it. Record the block as a Control. `http-engine` can imitate browser fingerprints later. |

## Decisions needed

1. **How many target applications use SSO or CAPTCHA, and where will the person be when signing in?** If most do, the person's window moves ahead of lending in C3. At a machine with a display, a normal window is enough. Working on a remote server needs the streamed view, which is more work and excludes passkeys, or the browser extension. *Recommended: build the window first, and for servers build the browser extension before the streamed view.* [#18](https://github.com/ryarmst/The-Orchestrator/issues/18) records an answer (2026-12-28): many do, the person signs in at the display of the machine that runs the constructor, and passkeys are left out for now. Lending was built first all the same, and the window after it.
2. **What should writes do by default?** *Recommended: allow on local test applications, ask everywhere else.* On 2026-12-29 this stayed a matter of the rules in the engagement, for public targets too.
3. **Should unlisted asset hosts be allowed outside test applications?** *Recommended: ask once per host after the first page load.* The previous version allowed them, which gives an injected page a way to send data out.
4. **How should this repository get the `@wasms` packages?** *Recommended: publish `core` and `materialize` to npm now.* Computed sign-in waits for them, and the Orchestrator needs them too if it is written in TypeScript. The plain name `wasms` was not registered on npm on 2026-12-27, and the WASMS README tells people to run `npx wasms`. Outside that repository, the command would run whatever someone publishes there, so register the name now.
5. **May the agent guess unlinked routes from a wordlist?** The December black-box runs missed ledgerline's exports because nothing links to them. *Recommended: yes, as an option of `crawl` that is off by default and has its own limit.*

## Changes

### 2027-01-02

| Change | Reason |
| --- | --- |
| A page that answers a form sign-in with a status of 400 or more is a failure, unless `checkUrl` answers with 2xx | An error page has no password field, so it passed for a success |
| `identityChange` goes by the fields of the body as well as by the path, and a sign-in outside `sign_in` is held | A list of paths and fields let account changes through (Mealie trial) |
| A step in the browser waits for the timers that it sets, and a navigation for an empty page to draw | Requests and content came after the answer |
| The answers of `leads` and `save_capture` are shorter, and `send_request` refuses a path with `{}` in it | Answers grew with the run, and a gap of a lead was sent as it was |
| `send_message` | In the example shop, a customer can follow another's order over a WebSocket. No agent could find it, because a page sends only the order it was allowed to read. |

### 2027-01-01

From a trial on a large application with many projects (GitLab 19.7.0, 1352 actions of pages, 1553 REST operations, 357 GraphQL fields):

| Change | Reason |
| --- | --- |
| `analyze` keeps a result that nobody was there to read, and the next call returns it | Each of seven calls took too long and began anew, so the agent never saw a result |
| What an exchange says is worked out once, and the reader of scripts has more room for new objects | 2781 exchanges and 364 scripts took 44 seconds, and now take 25 |
| `crawl` prefers pages whose path ends like none so far | The pages of each project and branch came again. As an administrator 60 pages had 34 kinds, and now 55 pages have 48 |
| `crawl` opens the page named as `start` first, and says how many waiting links are unlike any page so far | It went on with other pages, and "1000 links waiting" did not say whether to go on |
| Sections whose links lead out of the scope come last, and a redirect says where it leads | The help pages redirect to another site |
| A path such as `/api/:version/projects/:id` has parameters | The traffic could not confirm it, and 89 such leads doubled a request |
| Where the server makes many pages, a route of a script is a lead with an unknown beginning | 25 routes of other pages were put below `/shop/web/-/boards#` |

An agent with the version before these changes sent 240 of the 1352 actions, 71 of the 1553 REST operations and 35 of the 357 GraphQL fields in 225 turns. Leads named 139, 23 and 186 more.

From a trial on an application with one address for its operations (Zabbix 8.0.1, 422 actions and 25 older pages):

| Change | Reason |
| --- | --- |
| A value such as `action=host.edit` makes a lead of its own, and rules with `operation` see it | All operations were one lead, `/zabbix.php` |
| Scripts in pages, attributes and JSON are read, and classic scripts share their names | Only scripts with an address of their own were read |
| Address objects, query helpers and methods of old classes are followed | `url.setArgument("action", ...)` said nothing to the reader |
| A save removes traffic from memory only when its file is written, and long ones get several files | One text for all of it was too long, and the traffic of a State was lost |
| Scripts that are `public` are kept without the name of a file | One script came 75 times, and one capture had 188 MB |
| A write that a page sends while it is being opened counts once toward `writes` | Questions for news used at least 88 of 150 writes |
| The engagement can say what only reads (`reads`) | Every call of a JSON-RPC API is a `POST` |
| Names such as `massdelete` are destructive | `host.massdelete` ran as an ordinary write |

Before these changes no lead named an action. Afterwards `crawl` and `analyze`, without a model, named 254 of these 447 in about 260 pages. After the addresses that only read had been opened, leads and traffic together had 328.

### 2026-12-29

From the first trial on a real application (Juice Shop 20.5.0) and the decisions after it.

| Change | Reason |
| --- | --- |
| Public targets, with a setting for each target | Bug bounty programs. Writes and the container keep their defaults for them, which was decided on this day. |
| `identify` | Programs ask researchers to send a header or a user agent |
| 600 requests a minute and 20 a second in place of 120 a minute. Files of a page do not count and are kept. | One page with many images used up the minute |
| `sign_in` uses a button that something lies over | A greeting covered it |
| `sign_in` fails when a rule refused the request of the login form, and names the rule | The page of the refusal has no form, so it passed for a success |
| Socket.IO is read | Its refused packets held up the login |
| Routes behind `#` are pages of their own in `crawl` and `leads` | `crawl` opened 2 pages, and leads had addresses that do not exist |

After these changes, `crawl` opened 34 pages of Juice Shop as one user in two calls, and 31 of its 43 routes were confirmed. The run counted 156 requests. It loaded 88 files that did not count, and took 70 from the cache.

From a trial on an application that answers with pages (Redmine 6.1.7):

| Change | Reason |
| --- | --- |
| A write whose name says that it deletes is destructive | `POST /boards/1/topics/5/destroy` ran as an ordinary write |
| Protections can be turned off, each or all | Most runs are against isolated test systems |
| A form with a `_method` field gives a lead with that method | Changing and deleting at one address were one lead, listed as `POST` |
| Links that send another method (`data-method`, `data-turbo-method`, `up-method`, `hx-post` and so on) give a lead for that request, and `crawl` leaves them alone | 50 requests were named by such links and by no form, so no lead had them. 24 requests of the crawl opened an address that nothing else links to. |
| `send_request` adds the application's CSRF token, and `client.json` says how the application uses it | A write without it got 422 and lost the session |
| `crawl` opens new kinds of page first, with a limit for each path | Sorted and filtered lists took two thirds of 1,509 requests |
| The browser waits for its error page before it opens the next address | After an error without a body, the pages that followed were lost, about 65 in the trial |
| Line ends of a multipart body are corrected | Uploads were refused as unreadable although the guide explained them |

### 2026-12-28

| Change | Reason |
| --- | --- |
| The engagement scope is the limit and belongs to the Orchestrator, or to `engagement.yaml` without one. WASMS can only narrow it. | Three projects define scope (#19). WASMS gained an Engagement type, which selects mapped Interactions and can be edited by a model. |
| Scope is its own check, with paths, exclusions and an end date | An early *allow* rule could override a limit written as a rule |
| Secrets come from a provider when they are needed | #19 and Gemini's comment on it. Limiting recipes to their State's own secrets is new here. |
| Session export moves from "Later" to C3, as a loan | #18. The return of the session, the rule on identity providers' cookies and the expiry of a loan are new here. |
| C3 is split into six steps | It grew |

### 2026-12-27

The [previous version](https://github.com/ryarmst/wasms-constructor/blob/76aea85ab1abe04694032fc8900f7808514e3379/docs/design.md#changes-from-the-first-draft) lists what changed from the first draft.

**Added**

- Ways to start other than a crawl, leads, and reading scripts.
- Person requests, SMS codes, State ownership, testing side by side, and the extensions. Burp traffic reaches the model only as suggestions, which WASMS queues.
- The dialer, the WebSocket relay, the `opaque` kind, and rules for reads that act.

**From Gemini's review** ([the review itself](https://github.com/ryarmst/wasms-constructor/blob/ef340eb/docs/design-review-2026-12-27.md))

| Finding | Outcome |
| --- | --- |
| 1 Operator interface, 2 agent and executor roles, 4 rule changes as events | Adopted. The interface is not frozen before the orchestrator exists. |
| 3 Session export for `http-engine` | Put off at first, and in C3 since 2026-12-28 |
| 5 HAR handoff and shared metadata | Files can be fetched over the interface. The metadata sits beside the HAR entry, because fields inside it change its WASMS hash. |
| 6 Calls during sign-in, 7 proxy ports unreachable from the container | Adopted |
| 8 Traffic outside the proxy | WebRTC confirmed and closed with two other flags, one for each Chromium build. The suggested resolver rule did not stop it. DNS prefetching never fired in the test, with or without the proxy, so it is still open. |
| 9 Parsing gaps | Adopted, with `opaque` as its own kind. Counting persisted queries as writes would still allow them wherever writes are allowed. |
| 10 Address pinning, streaming, size limits | Pinning needs the dialer. A size limit alone hides large bodies from the rules, so those are opaque. |
| 11 Matching an approval to a retry | Adopted with values included. Field names alone would let one approved role change allow any other. |
| 12 Tokens held in memory | Adopted, for tokens the browser sent and only for their own origin |
| 13 Read-only crawl | Adopted, except for the token refresh request |
| 14 `@playwright/mcp` | Dropped in favour of nine tools on stable Playwright |
| Session import with `storageState` | Replaced by the browser extension, because `storageState` leaves out `sessionStorage` |
