# wasms-constructor: design

Status: revised 2026-12-27. **Phase C1 is built** except for its shopfront run, and **C2** except for computed sign-in and its measurements; the rest is proposed. This revision adds discovery beyond the crawl, people testing alongside the agent, and sign-ins that wait for a person. It also takes in [Gemini's review](https://github.com/ryarmst/wasms-constructor/pull/1). [The last section](#changes-in-this-revision) lists what changed and why.

## Purpose

`wasms-constructor` lets a language model explore a running web application and build its [WASMS](https://github.com/ryarmst/Web-Application-Surface-Area-Specification) model, alone or alongside a person who is testing the same application. A person starts it from a coding harness such as Claude Code. The agent then works with two MCP servers:

| Server | Job | Sends traffic |
| --- | --- | --- |
| `wasms-constructor` | Reaches the application: browser, requests, sessions, scope, approvals, capture. Collects leads. | Yes. The agent has no other way to send any. |
| `wasms mcp` | Holds the model: queries, imports, mapping, checks, a list of what is unknown | Never |

WASMS keeps crawling and testing outside its own repository ([ADR 0019](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/docs/decisions/0019-testing-boundary.md)). Its [M6 plan](https://github.com/ryarmst/Web-Application-Surface-Area-Specification/blob/main/notes/m6-plan.md) leaves the exploration loop to a future orchestrator, with an ordinary agent driving it until then. This project gives that agent its tools.

**In scope:** finding what the application exposes, and recording what each test identity gets from it with ordinary requests.

**Out of scope:** attack payloads, fuzzing, race conditions and malformed requests. Those belong to the orchestrator and [`http-engine`](https://ryarmst.github.io/http-scan-engine/), which already has rate budgets, scope limits and wire-level control for them.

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

People and their tools use one interface, with commands over HTTP and a stream of events. The web page, the extensions and later the orchestrator can all be clients of it.

| Area | Functions |
| --- | --- |
| Run | Pause, resume, stop, limits, log |
| States | Sign in, take over, hand back, import a session |
| Person requests | List, answer, refuse |
| Rules | Read, change for this run |
| Leads | List, add, take |
| Files | Fetch HAR files and scripts, so that clients do not need the same disk |

There are three tokens:

| Token | Held by | Allows |
| --- | --- | --- |
| Agent | The harness | The MCP tools |
| Helper | An extension | Listing and adding leads, answering person requests of the `code` kind |
| Operator | The person | Everything, including approvals and rules |

The constructor starts from a configuration and does not rewrite it. When a person chooses *always allow*, the rule applies to the run and is sent out as an event. The command line saves it to `engagement.yaml`, and an orchestrator would save it in its own store.

An orchestrator needs two things from this project. It can run an agent against the MCP endpoint, or call the operator interface without a model, for example to sign in and pass the session to `http-engine`. The agent loop itself stays outside this process. The interface is not frozen until the orchestrator exists.

### Keeping the agent inside the fence

The proxy governs what the constructor sends. It cannot govern a harness that also has a shell: `curl`, a script or a web-fetch tool would bypass it, and the shell could edit the scope file or call the operator interface. A prompt asking the agent not to do that is not a control.

| Target | Requirement |
| --- | --- |
| Local test applications | A normal harness is acceptable. |
| Anything else | The agent has no shell and no web tools, only the two MCP servers. Alternatively it runs in a container whose only routes lead to the two MCP endpoints and its model provider. It has no route to the proxy ports. |

In both cases the scope file is read at startup from outside the agent's working folder.

## Scope and rules

Each host falls into one of four groups:

| Group | Treatment | Captured |
| --- | --- | --- |
| **Target** | The rules below apply | Yes |
| **Assets** (CDNs, fonts) | `GET` for scripts, source maps, styles, fonts and images, without the State's credentials | Scripts and source maps only |
| **Sign-in** (identity providers) | Open only while that State is signing in | No |
| **Everything else** | Refused, and listed so a person can add the host | No |

The proxy recognises an asset request by `Sec-Fetch-Dest`, which a page cannot forge. `send_request` cannot reach asset hosts, and the constructor fetches source maps itself. An unlisted host on plain HTTP is refused, because the header is missing there.

A page can put data into the address of an image, so an unlisted asset host is a way out for data. Local test applications allow unlisted hosts. Elsewhere the first page load lists the hosts it wanted, and the person accepts them on one card.

For target hosts, the first matching rule wins:

```yaml
name: shopfront
targets: ["http://127.0.0.1:8081"]
signIn: []
unlistedAssets: allow      # "ask" for anything but a test system

rules:
  - name: no identity changes
    match: { writes: true, bodyField: [role, isAdmin, permissions, password] }
    then: ask
  - name: cannot be read
    match: { kind: opaque }
    then: ask
  - name: keep sessions alive
    match: { path: "/logout|/signout" }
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

limits: { perMinute: 120, total: 5000, writes: 300, codes: 5 }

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

- By method for REST and pages: `DELETE` is destructive, and `POST`, `PUT` and `PATCH` are writes.
- By operation for GraphQL, using a parser: a query is a read even though it is a `POST`, and a mutation is a write. Every operation in a batch counts, and the strictest result applies. Queries sent in a `GET` are parsed the same way.
- SOAP and JSON-RPC calls are writes unless a rule names the operation as a read.
- Each WebSocket message the client sends is classified like a request body.
- A body is parsed by its content as well as its `Content-Type`, since some servers accept JSON sent as `text/plain`.
- A request is **opaque** when the rules cannot tell what it does: a body that does not parse or exceeds the size limit, a persisted GraphQL query sent only as a hash, or a binary message. It has its own kind so that `other writes: allow` does not let it through.
- `bodyField` matches a member name at any depth in JSON, form, GraphQL variables, inline arguments and input objects.
- The model's `safety` value can make a request stricter and never more permissive, since the agent writes the model.

**During a crawl** the State is read-only. The one exception is its token refresh request, because refusing that would end the session.

Cloud metadata addresses are always refused, including their IPv6-mapped forms. Private addresses are refused unless they are listed as targets. Event streams and large downloads pass through without being buffered, and only their beginning is kept.

### Approvals

A request that matches `ask` is held for a few seconds in case the person is watching, then refused with a message naming the rule. The request stays on the web page. Holding it for minutes would run into the timeouts of pages and MCP clients.

- **After approval,** the agent sees it in `status` and tries again. For a direct request that means sending it again. For a click in the browser it means repeating the step, since the page has already shown an error.
- **What an approval covers:** State, method, host, path, operation and body, with values. Fields that change on every request (CSRF tokens, idempotency keys, timestamps, signatures) are left out by name. Approving `role: editor` therefore does not approve `role: admin`.
- **When nobody is there,** the run either carries on and leaves the request in the queue (the default), or pauses.

The page groups similar requests into one card. The choices are *allow once*, *allow for this run*, *always allow* and *refuse*.

## Working with a person

### Requests to the person

Some steps need a person: a code sent by SMS, a push notification, a CAPTCHA, an approval. All of them use one mechanism, a **person request**, so the web page, the terminal and an extension can all answer them.

| Kind | Example | The person gives |
| --- | --- | --- |
| `code` | SMS, email or voice code | A value |
| `act` | Approve a push, solve a CAPTCHA, touch a security key | "Done", after doing it |
| `sign-in` | SSO | A signed-in browser context |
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

Two parties using one session interfere with each other: one signs out, uses up a CSRF token or changes data while the other is watching. Each State therefore has one owner at a time: the **agent**, a **person** or a **sign-in**.

- A person takes a State over from the web page. The agent's calls for it return `busy`, and it works with other States.
- During a sign-in, all agent calls for that State are refused. Otherwise a misled agent could send requests while the rules for that State are relaxed.
- When the person hands the State back, the constructor checks the session and tells the agent which requests the person made, since data may have changed.

People should test with accounts of their own. Some applications allow one session per account, and an account's data changes under both testers. If an account is shared, the person takes the State over first.

### Testing side by side

| The person works in | Session | How their traffic is captured | Rules |
| --- | --- | --- | --- |
| The State's own browser window | The State's | By the proxy | Scope and address checks hold. `ask` counts as approved and is logged, because a person is acting. |
| Their own browser, through Burp | Their own | The person picks exchanges and suggests what they show | None. The person is responsible for their own requests. |
| Any tool, imported afterwards | Their own | HAR or Burp export | None |

The State's own window needs no extension and comes first.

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

During a sign-in, the rules are relaxed only for the requests of the sign-in itself on target hosts, so the password rule does not block the login.

*Person* sign-in needs a browser the person can see. On a machine with a display that is an ordinary window. On a server without one, the web page can show the context's screen and pass on clicks and typing. That does not support passkeys or security keys.

Some applications send a token as a header and keep it in storage or only in memory. The proxy has seen that header on the page's own requests, so it adds the latest value to direct requests of the same State. Only values sent by the browser are used, and only for the origin they were sent to. A token the agent typed into `send_request` is never picked up.

Direct requests for one State run one at a time. If an application replaces the session cookie on every response with no grace period, a request from the page can still overtake a direct one. A resulting 401 is retried once after the session is checked, for reads only.

### What the agent can see

Tools take the name of a secret and never return its value. The secrets file is readable only by its owner and stays out of the repository.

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

1. **Collect.** Every script the browser loads is saved under the hash of its content, with its URL and the States that received it. Source maps and scripts that are named but not loaded are fetched through the proxy under the same rules.
2. **Extract.** Code parses each script and finds requests, GraphQL documents, client-side routes, WebSocket and event stream addresses, storage keys, `postMessage` listeners and DOM sinks. It works offline and does not use a model.
3. **Interpret.** The agent gets the unresolved places as short excerpts, for example a request function whose base path comes from a variable. It never needs a whole bundle in its context.
4. **Compare.** Fields that a script sends and no recorded request contains are leads for parameters. Showing which functions never ran, as a hint at what to try next, is not built.

Client-side facts go to the `client` block that a WASMS `document` Interface already has: routes, storage, message listeners, sinks and bundles.

**Precautions**

- The extractor never runs a script, and stops on size and time limits.
- File names in a source map are treated as text and never used as paths on disk.
- A key found in a script is reported and never used.
- Fetching an administrator's script as another State is an ordinary read, and the result is worth recording as an Observation.

### Other sources of leads

- **Responses:** links, ids that fit another path, and hosts.
- **Documents:** `robots.txt`, the sitemap, OpenAPI, WSDL, and GraphQL introspection if the server answers it.
- **Source code:** the agent reads it and records routes as leads. Comparing them with confirmed Interactions shows which code is exposed.
- **A person,** through the web page or a "follow up" suggestion.
- **A wordlist,** off by default. Heavier guessing belongs to `http-engine`.

## Tools

| Tool | Does |
| --- | --- |
| `status` | States with owner and session, person requests, remaining limits, refused and approved requests, open leads, traffic not yet saved |
| `sign_in` | Signs a State in, or returns `waiting` with a person request |
| `ask_person` | Raises a `code` or `act` request for a field or page of a State |
| `wait` | Returns when a person request is answered, or after 45 seconds |
| `browser_*` | Navigate, go back, snapshot, click, type, fill a form, select, press a key, wait. Nine small tools on stable Playwright, each with a `state` argument. |
| `send_request` | Sends one request as a State: method, URL, headers and body, or the output of `render_request` from `wasms mcp`, with its session values filled in |
| `crawl` | Visits links as a State within a page limit, without a model |
| `analyze` | Extracts leads from the collected scripts and responses. Files are for the command below only, so the agent cannot name one. |
| `leads` | Lists, adds and settles leads |
| `save_capture` | Writes the traffic since the last save to a HAR file and returns its path with a short summary |
| `check_rules` | Says what the rules would do with a request, without sending it |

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

HAR has no place for WebSocket messages. The proxy writes them to the log at first; turning them into WASMS evidence comes later.

## What it needs from WASMS

| Needed | State in WASMS | Until then |
| --- | --- | --- |
| Query tools, `render_request` | Done (L1) | |
| HAR, Burp and OpenAPI import | Done, as commands | `save_capture` returns the command to run |
| State, sender and discovery method from the context file | **Missing, and not in the plan.** The importer attributes traffic by recognising sign-ins, so SSO sessions become Unattributed. | Correct it by hand |
| Script bodies kept and hashed by content | **Missing, and not in the plan** | Kept in the run folder |
| A link from a script position to an Interaction | **Missing.** `client.calls` can name only an Interface. | `provenance.sourceRef` on the Interaction |
| A Workflow step that asks the tester for a value | **Partly there.** Observations can say a value is `external` ("supplied by the tester at run time, e.g. an OTP"), but a Workflow step's bindings cannot. | The sign-in recipe stays in `engagement.yaml` |
| The suggestion queue, with tools to list, claim and settle suggestions | Planned with M8 and L2, not started | The State's own window, or a file of selected Burp items |
| `propose_changes` | L2, not started | Edit an application folder |
| `ingest_capture`, `map_traffic`, the mapping checks | L3, not started | GraphQL and SOAP cannot be mapped from traffic without a script |
| `gaps`, `record_gap`, how an Interaction was found | L4, not started | Leads stay in the run folder |
| `@wasms/core` and `@wasms/materialize` as packages | Private, not published | Needed for computed sign-in only |

Building the constructor first is useful for REST applications. For the full loop, L3 is the part that matters most. Discovery beyond the crawl depends on L2, and would gain from moving `record_gap` forward from L4.

## Phases

| Phase | Delivers | Done when |
| --- | --- | --- |
| **C1 Reach** | Proxy, dialer and relay with rules and limits, browser contexts, form and static sign-in, State ownership, `browser_*`, `send_request`, `save_capture`, `status`, the log. Scripts, script positions and the context file are captured from the start, since they cannot be added to old captures. Codes are answered with a terminal command. `ask` means refuse. Local test applications only. | The nine kinds of request, WebRTC, a refused WebSocket message, an oversized body and a refused address are automated tests, and all are stopped. An agent maps shopfront and finds at least the 24 of 29 API items the December browser run found. |
| **C2 Cover** | `crawl`, `analyze`, `leads`, computed sign-in, the agent guide | Signed ledgerline requests succeed. The share of the API items missed in December that `analyze` finds is measured. |
| **C3 Oversee** | The operator interface and web page (approvals, person requests, pause, stop, log), the State's own window, saved sessions and the container setup | A test application that sends codes blocks only its own State while others continue. From inside the container, a direct request to the application, a proxy port and the operator interface all fail. **Required before any target that is not a local test application.** |
| **C4 Join** | The agent works through the WASMS suggestion queue. Optionally, the connection from the Burp extension for leads and codes. | A person suggests an Interaction from Burp. The agent adds it to the model, tries it as every other State, and the suggestion links to the result. |
| **C5 Loop** | The full loop with WASMS L3 and L4 | An agent maps shopfront, bookhive and ledgerline from a URL and test accounts with no generator script and no person, scored against the December runs |
| **Later** | Browser extension, SMS gateway, streamed sign-in, session export for `http-engine`, WebSocket evidence, unattended runs with a cheaper model for routine steps | |

**C1 on 2026-12-27:** everything it delivers is built, and the refusals in the first half of its exit test are automated in `test/fence.test.ts` and pass on both Chromium builds. The shopfront run is still to do, since that application was not available where C1 was built.

C1 comes before the web page because it answers the main question soonest: whether these tools produce better models than an agent with a browser and scripts. C4 and C5 do not depend on each other. C4 needs the WASMS suggestion queue and L2, and little new code here. It can be tested with suggestions added by hand before the Burp extension exists.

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
| Saved sessions are stolen from the run folder | Owner-only file permissions, test accounts, deletion at the end of the engagement |
| Writes damage test data | Write limit, rules on body fields, a list of writes at the end |
| Scripts yield many leads that lead nowhere | Leads stay out of the model until they have a method and path, and following them has its own limit |
| The proxy changes how the application behaves, because its TLS and HTTP/2 differ from Chrome's | A site that blocks automated clients may refuse it. Record the block as a Control. `http-engine` can imitate browser fingerprints later. |

## Decisions needed

1. **Where will the person be when signing in through SSO?** At a machine with a display, a normal window is enough. Working on a remote server needs the streamed view, which is more work and excludes passkeys, or the browser extension. *Recommended: build the window first, and for servers build the browser extension before the streamed view.*
2. **What should writes do by default?** *Recommended: allow on local test applications, ask everywhere else.*
3. **Should unlisted asset hosts be allowed outside test applications?** *Recommended: ask once per host after the first page load.* The previous version allowed them, which gives an injected page a way to send data out.
4. **How should this repository get the `@wasms` packages?** *Recommended: publish `core` and `materialize` to npm before C2.* C1 does not need them. The plain name `wasms` was not registered on npm on 2026-12-27, and the WASMS README tells people to run `npx wasms`. Outside that repository, the command would run whatever someone publishes there, so register the name now.
5. **May the agent guess unlinked routes from a wordlist?** The December black-box runs missed ledgerline's exports because nothing links to them. *Recommended: yes, as an option of `crawl` that is off by default and has its own limit.*

## Changes in this revision

The [previous version](https://github.com/ryarmst/wasms-constructor/blob/76aea85ab1abe04694032fc8900f7808514e3379/docs/design.md#changes-from-the-first-draft) lists what changed from the first draft.

**Added**

- Ways to start other than a crawl, leads, and reading scripts.
- Person requests, SMS codes, State ownership, testing side by side, and the extensions. Burp traffic reaches the model only as suggestions, which WASMS queues.
- The dialer, the WebSocket relay, the `opaque` kind, and rules for reads that act.

**From Gemini's review**

| Finding | Outcome |
| --- | --- |
| 1 Operator interface, 2 agent and executor roles, 4 rule changes as events | Adopted. The interface is not frozen before the orchestrator exists. |
| 3 Session export for `http-engine` | Later, since the orchestrator that would pass it on does not exist yet |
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
