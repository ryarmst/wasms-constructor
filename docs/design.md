# wasms-constructor: design

Status: **proposed**, 2026-12-23. Nothing is built. This revises a first draft by Gemini; [the last section](#changes-from-the-first-draft) lists what changed and why.

## Purpose

`wasms-constructor` lets a language model explore a running web application and build its [WASMS](https://github.com/ryarmst/Web-Application-Surface-Area-Specification) model. A person starts it from a coding harness such as Claude Code. The agent then works with two MCP servers:

| Server | Job | Sends traffic |
| --- | --- | --- |
| `wasms-constructor` | Reaches the application: browser, requests, sessions, scope, approvals, capture | Yes, and it is the only part that does |
| `wasms mcp` | Holds the model: queries, imports, mapping, checks, a list of what is unknown | Never |

WASMS keeps crawling and testing outside its own repository ([ADR 0019](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/decisions/0019-testing-boundary.md)). Its [M6 plan](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/notes/m6-plan.md) leaves the exploration loop to a future orchestrator, with an ordinary agent driving it until then. This project gives that agent its tools.

**In scope:** finding what the application exposes, and recording what each test identity gets from it with ordinary requests.

**Out of scope:** attack payloads, fuzzing, race conditions and malformed requests. Those belong to the orchestrator and [`http-engine`](https://ryarmst.github.io/http-scan-engine/), which already has rate budgets, scope limits and wire-level control for them.

## What the design rests on

### The mapping experiment

In December 2026, twelve agents mapped three test applications: shopfront (REST), bookhive (GraphQL) and ledgerline (SOAP and signed REST).

| Finding | Consequence here |
| --- | --- |
| Black-box runs found 75% to 83% of the API. Runs given the source found all of it. | Ask for source or an API description first. The agent reads the source itself. |
| The browser runs did best of the black-box runs (50 of 60 items, against 45 and 46). They found the routes the interface calls and missed the rest. | Use the browser and direct requests together, and report what was never reached. |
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

Four related points were tested with the same setup:

- With `ignoreHTTPSErrors`, the browser accepted certificates made by the proxy without a CA being installed, including for a site with HSTS preloading and pinned keys. The proxy saw the method and path of every HTTPS request.
- `mockttp` 4.7 (Apache-2.0, TypeScript) worked as the proxy, with one port per State and WebSocket messages recorded.
- Playwright's `context.request` went through the same proxy and shared cookies with the browser, including one that changed on every response.
- The tools of `@playwright/mcp` 0.0.88 can drive a browser context that another program created. They need the exact Playwright version that package pins.

These tests ran on local servers. HTTP/2 to a real server, large downloads and sites that fingerprint TLS clients are untested.

## Architecture

```mermaid
flowchart LR
    Person((Person))
    Agent["Agent in a harness"]
    subgraph C["wasms-constructor (one process)"]
        MCP["MCP endpoint"]
        Page["Local web page"]
        Ctx["One browser context<br/>per State"]
        Proxy["Policy proxy<br/>one port per State"]
        Run["Run folder<br/>HAR files, log"]
    end
    W["wasms mcp"]
    App["Application"]

    Person <--> Page
    Agent <--> MCP
    Agent <--> W
    MCP --> Ctx --> Proxy --> App
    Page --> Proxy
    Proxy --> Run --> W
```

**The proxy is the single point of control and capture.** Everything the constructor sends goes through it: pages, scripts, redirects, WebSockets, service workers and direct requests. It decides, records and forwards. If it stops, nothing gets out.

**One port per State** tells the proxy who is asking. Every exchange is recorded with its State, so nothing has to be guessed later from cookies.

**One browser context per State** is the only holder of that State's session. Direct requests use the same context through `context.request`, so there is no second cookie jar to keep in step.

**One long-running process** serves the MCP endpoint (Streamable HTTP) and the web page on a loopback port. Sessions survive when the harness restarts or compacts its context.

```bash
wasms-constructor up engagement.yaml
claude mcp add --transport http constructor http://127.0.0.1:4747/mcp --header "Authorization: Bearer <agent token>"
claude mcp add wasms -- wasms mcp --store ./store
```

### Keeping the agent inside the fence

The proxy governs what the constructor sends. It cannot govern a harness that also has a shell: `curl`, a script or a web-fetch tool would bypass it, and the shell could edit the scope file or call the approval page. A prompt asking the agent not to do that is not a control.

| Target | Requirement |
| --- | --- |
| Local test applications | A normal harness is acceptable. |
| Anything else | The agent has no shell and no web tools, only the two MCP servers. Alternatively it runs in a container whose only routes lead to the proxy, the two MCP servers and its model provider. |

In both cases:

- The agent's token does not work on the web page. Approving needs a second token, which is shown only to the person.
- The scope file is read at startup from outside the agent's working folder. Later changes go through the web page.

## Scope and rules

Each host falls into one of four groups:

| Group | Treatment | Captured |
| --- | --- | --- |
| **Target** | The rules below apply | Yes |
| **Assets** (CDNs, fonts) | `GET` for scripts, styles, fonts and images, from the browser only | No, but the host is logged |
| **Sign-in** (identity providers) | Open only while that State is signing in | No |
| **Everything else** | Refused, and listed so a person can add the host | No |

Static assets from unlisted hosts are allowed by default, because pages break without them and a normal visit would load them too. An engagement can turn this off.

For target hosts, the first matching rule wins:

```yaml
name: shopfront
targets: ["http://127.0.0.1:8081"]
signIn: []
allowUnlistedAssets: true

rules:
  - name: no identity changes
    match: { writes: true, bodyField: [role, isAdmin, permissions, password] }
    then: ask
  - name: keep sessions alive
    match: { path: "/logout|/signout" }
    then: ask
  - name: destructive
    match: { kind: destructive }
    then: ask
  - name: other writes
    match: { writes: true }
    then: allow        # "ask" for anything but a test system
  - name: reads
    match: { kind: read }
    then: allow

limits: { perMinute: 120, total: 5000, writes: 300 }

states:
  - { name: Anonymous }
  - { name: Alice, signIn: form, secret: shop/alice }
  - { name: Bob, signIn: person }
```

**How a request is classified**

- By method for REST and pages: `DELETE` is destructive, and `POST`, `PUT` and `PATCH` are writes.
- By operation for GraphQL: a query is a read even though it is a `POST`, and a mutation is a write. Every operation in a batch counts, and the strictest result applies.
- SOAP and JSON-RPC calls are writes unless a rule names the operation as a read.
- A body the proxy cannot parse is a write.
- The requests of a State that is signing in are allowed on target hosts, so the password rule does not block the login itself.
- `bodyField` matches a member name at any depth in JSON, form, GraphQL variables and inline arguments.
- The model's `safety` value can make a request stricter and never more permissive, since the agent writes the model.

The proxy resolves each host once, checks the address, and connects to that same address. Cloud metadata addresses are always refused. Private addresses are refused unless they are listed as targets.

### Approvals

A request that matches `ask` is held for a few seconds in case the person is watching, then refused with a message naming the rule. The request stays on the web page. If the person approves it, the agent sees that in `status` and sends it again. Holding it for minutes would run into the timeouts of pages and MCP clients.

The page groups similar requests into one card. The choices are *allow once*, *allow for this run*, *always allow* (written to the scope file) and *refuse*. In an unattended run, `ask` means refuse, and the agent moves on.

## Signing in

| Way | How |
| --- | --- |
| **Form** | The constructor fills in the login form from a stored secret, and generates the TOTP code if there is one. It runs again when the session expires. |
| **Static** | An API key, bearer token or basic credential is added to each request of that State. |
| **Computed** | HMAC signatures and WS-Security digests, using the recipe in the WASMS model and `computeValue` from `@wasms/core`. |
| **Person** | For SSO, MFA and CAPTCHA. The person signs in to that State's browser context, and the agent continues with the session. |

*Person* sign-in needs a browser the person can see. On a machine with a display that is an ordinary window. On a server without one, the web page can show the context's screen and pass on clicks and typing. That does not support passkeys or security keys.

Applications that keep a token in `localStorage` need it as a header on direct requests. The State names the storage key and the header, and the constructor suggests both from the traffic it has seen.

Direct requests for one State run one at a time. If an application replaces the session cookie on every response with no grace period, a request from the page can still overtake a direct one. A resulting 401 is retried once after the session is checked, for reads only.

### What the agent can see

Tools take the name of a secret and never return its value. The secrets file is readable only by its owner and stays out of the repository.

This does not keep test credentials from the model. WASMS stores evidence as captured ([ADR 0022](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/decisions/0022-evidence-redaction-optional.md)), so a recorded sign-in request contains the test password, and `get_evidence` returns it. Use accounts made for testing. Traffic to identity providers is never captured, which keeps a person's own SSO password out.

## Tools

| Tool | Does |
| --- | --- |
| `status` | States and their sessions, remaining limits, refused and approved requests, traffic not yet saved |
| `sign_in` | Signs a State in, or asks the person to |
| `browser_*` | Navigate, go back, snapshot, click, type, fill a form, select, press a key, wait. These are Playwright MCP's own tools with a `state` argument added. |
| `send_request` | Sends one request as a State: method, URL, headers and body, or the output of `render_request` from `wasms mcp`, with its session values filled in |
| `crawl` | Visits links as a State within a page limit, without a model (see below) |
| `save_capture` | Writes the traffic since the last save to a HAR file and returns its path with a short summary |
| `check_rules` | Says what the rules would do with a request, without sending it |

Playwright MCP offers 25 tools by default. Only those listed are passed on. Its tools for running code, changing cookies or storage and rewriting routes are left out.

Results are short. Page and response text is returned between randomly named markers and described as data, as `wasms mcp` does. This lowers the risk of planted instructions and does not remove it, so the rules above must hold even when the agent has been misled.

## How a model gets built

1. **Prepare.** The person gives the URL, the test accounts and, if they exist, the source or an API description. The agent imports the description and reads the source for routes.
2. **Crawl.** Code follows links and safe navigation as each State. It samples a few pages per URL pattern, and reads `robots.txt`, the sitemap and paths found in the application's own scripts. It clicks no buttons and submits no forms.
3. **Import and map.** The agent saves the capture, gives it to `wasms mcp`, decides how the traffic maps to the model, and fixes what the checks report.
4. **Explore.** The agent uses the browser for what a crawler cannot finish: forms, checkouts, multi-step flows.
5. **Compare States.** For each Interaction, the agent sends one ordinary request as every State that has not tried it, using values already recorded. Writes follow the rules above.
6. **Repeat** from step 3 until several rounds add nothing, or a limit is reached.
7. **Report** what was never reached, which requests were refused, and which writes were sent, so a person can clean up.

Each exchange records how it was found: crawled, clicked, taken from the source or an API description, taken from a script, or guessed. A reader can then judge how complete the model is.

## What is recorded

Each run has a folder:

- **HAR files**, one per State and save, holding target traffic only. Two extra fields carry the State and how the request was found. Bodies are complete, because WASMS has its own rule for trimming them that keeps the original size and hash.
- **A log**, one JSON line per tool call, decision, approval, sign-in and request, joined by an id. It refers to exchanges by hash and does not copy them.

HAR has no place for WebSocket messages. The proxy writes them to the log at first; turning them into WASMS evidence comes later.

## What it needs from WASMS

| Needed | State in WASMS | Until then |
| --- | --- | --- |
| Query tools, `render_request` | Done (L1) | |
| HAR and OpenAPI import | Done, as commands | `save_capture` returns the command to run |
| State taken from the HAR file | **Missing, and not in the plan.** The importer attributes traffic by recognising sign-ins, so SSO sessions become Unattributed. | Correct it by hand |
| `propose_changes` | L2, not started | Edit an application folder |
| `ingest_capture`, `map_traffic`, the mapping checks | L3, not started | GraphQL and SOAP cannot be mapped from traffic without a script |
| `gaps`, `record_gap`, how an Interaction was found | L4, not started | `matrix` lists untested cells |
| `@wasms/core` and `@wasms/materialize` as packages | Private, not published | Needed for computed sign-in only |

Building the constructor first is useful for REST applications. For the full loop, L3 is the part that matters most.

## Phases

| Phase | Delivers | Done when |
| --- | --- | --- |
| **C1 Reach** | Proxy with rules and limits, browser contexts, form and static sign-in, `browser_*`, `send_request`, `save_capture`, `status`, the log. `ask` means refuse. Local test applications only. | The nine kinds of request above are automated tests, and all are stopped. An agent maps shopfront and finds at least the 24 of 29 API items the December browser run found. |
| **C2 Cover** | `crawl`, computed sign-in, how each request was found, the agent guide | Signed ledgerline requests succeed, and the crawl's share of shopfront is measured |
| **C3 Oversee** | The web page (approvals, pause, stop, log, *person* sign-in) and the container setup | From inside the container, a direct request to the application fails and the approval API refuses the agent's token. **Required before any target that is not a local test application.** |
| **C4 Loop** | The full loop with WASMS L3 and L4 | An agent maps shopfront, bookhive and ledgerline from a URL and test accounts with no generator script and no person, scored against the December runs |
| **Later** | WebSocket evidence, unattended runs with a cheaper model for routine steps, `http-engine` as a second way to send | |

C1 comes before the web page because it answers the main question soonest: whether these tools produce better models than an agent with a browser and scripts.

When the orchestrator exists, it can call the same process. Its plan already allows for a browser-based executor beside `http-engine`.

## Risks

| Risk | Handling |
| --- | --- |
| A page or response tells the agent to do something | Rules in the proxy, no other route out, text marked as data |
| Another website open in the person's browser calls the local page | Loopback only, a token, and checks of `Host` and `Origin`, as `wasms serve` does |
| Writes damage test data | Write limit, rules on body fields, a list of writes at the end |
| The proxy changes how the application behaves, because its TLS and HTTP/2 differ from Chrome's | A site that blocks automated clients may refuse it. Record the block as a Control. `http-engine` can imitate browser fingerprints later. |
| Playwright MCP is at version 0.0.x and pins a pre-release Playwright | Pin exact versions, and keep the wrapper small enough to replace |

## Decisions needed

1. **Where will the person be when signing in through SSO?** At a machine with a display, a normal window is enough. Working on a remote server needs the streamed view, which is more work and excludes passkeys. *Recommended: build the window first unless SSO targets will be mapped from a server.*
2. **How should this repository get the `@wasms` packages?** *Recommended: publish `core` and `materialize` to npm before C2.* C1 does not need them.
3. **What should writes do by default?** *Recommended: allow on local test applications, ask everywhere else.*
4. **May the agent guess unlinked routes from a wordlist?** The December black-box runs missed ledgerline's exports because nothing links to them. *Recommended: yes, as an option of `crawl` that is off by default and has its own limit.*

## Changes from the first draft

**Corrected**

| First draft | Problem | Now |
| --- | --- | --- |
| `route()` enforces the rules on every request, redirects included | Redirects and WebSockets reached an out-of-scope server in the test above | A policy proxy |
| A proxy was put off to avoid installing a root CA | A browser the constructor starts does not need one | The proxy comes first |
| Safety holds "regardless of LLM intent" | A harness with a shell can bypass the constructor, edit its rules or approve its own requests | Containment and separate tokens |
| Rules match host, method and path | They would have allowed the role change that happened in December, and they treat every GraphQL query as a write | Rules read bodies and operations |
| Secrets can never reach the model or logs | Captured sign-ins contain them, and `wasms mcp` returns evidence as stored | The limit is stated, and test accounts are required |
| Hosts are resolved and checked before the browser connects | The browser resolves again, so the address can change in between | The proxy connects to the address it checked |
| The agent can be used from phase C2, with WASMS tools assumed to exist | Those tools are phases L2 to L4 of M6, none of them started | Dependencies are listed, and an agent can use C1 |
| Manual sign-in opens a window | A server has no display to open it on | Two ways, and a decision |

**Removed or simplified**

- A separate HTTP client with cookies copied both ways: `context.request` shares the session already.
- New browser tools: Playwright MCP's are reused.
- An encrypted vault: its key would have to sit beside it for unattended use. File permissions and disk encryption do the same job.
- Redaction switches and secret scrubbing: WASMS keeps evidence as captured by decision, and has its own optional redaction rules.
- Route extraction from source for eight frameworks: the agents that read source found everything without it.
- SQLite and JSONL copies of the log, the Unix socket and the stdio bridge: one log file and one HTTP endpoint are enough.
- Figures with no measurement behind them, such as a 60% baseline from the crawler and requests 10 to 50 times faster than the browser. C2 measures the first.

**Kept:** the separate repository, the division of work with `wasms mcp`, several signed-in States at once, host groups, grouped approvals saved to the scope file, incremental HAR files, crawling before spending model tokens, sign-in by a person, and a log that joins each request to the call and rule behind it.
