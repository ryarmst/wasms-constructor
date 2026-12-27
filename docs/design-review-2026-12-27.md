# Design review: wasms-constructor against The Orchestrator roadmap

Reviewer: Antigravity (Gemini), 2026-12-27. Scope: `docs/design.md` (proposed 2026-12-23), reviewed against the WASMS 0.6 M6 plan (`notes/m6-plan.md`, ADRs 0019 and 0022), `http-scan-engine/docs/control-plane-api.md`, and the planned **Orchestrator** web application that will manage engagements and kick off exploratory scans with `wasms-constructor`.

## Summary

The core transport and isolation architecture in `docs/design.md` is sound. Basing proxy enforcement on an empirical 9-vector egress test rather than Playwright `route()`, assigning one proxy port and one browser context (`context.request`) per State, separating the agent token from the operator token, and sequencing C1 ahead of C3 all hold up. None of the findings below question those choices.

The main gaps fall into two categories:

1. **Orchestrator readiness (Findings 1–5):** `wasms-constructor` is currently shaped as a CLI-started, single-operator tool with an embedded web page (`wasms-constructor up engagement.yaml`). When The Orchestrator web app needs to launch, monitor, pause, approve, and feed sessions between `wasms-constructor` and `http-scan-engine`, coupling control to an embedded UI and in-place YAML edits will force rework. Defining a clean headless **Operator Control API** upfront (matching `http-scan-engine`'s `/rpc` + `/ws` split) makes C3's local web page a thin client and lets The Orchestrator plug in later without redesigning the daemon.
2. **Security, proxy, and session edge cases (Findings 6–13):** Several subtle enforcement bypasses (`signing_in` window callable by the agent, agent container route to proxy ports, non-HTTP browser egress, unparseable bodies falling through to `other writes: allow`, and approval retry matching) should be tightened before C1/C3 implementation.

---

## Orchestrator readiness (settle before C1/C3 interfaces freeze)

### 1. Separate the Operator Control API from the embedded web page

`docs/design.md` pairs the MCP endpoint with a "Local web page" for approvals, pause/stop, logs, rule edits, and *person* sign-in, and notes that *"When the orchestrator exists, it can call the same process."*

Right now there is no documented machine-readable operator interface—unlike `http-scan-engine`, which exposes a headless control plane (`POST /rpc`, `GET /ws`, `GET /health`) with explicit CORS and bearer-token auth for an Orchestrator web UI.

**Recommendation.** Define an explicit **Operator Control API** authenticated with the operator token (never accepted by the agent token):

- **Commands (HTTP / JSON-RPC):** run lifecycle (`start`/`pause`/`resume`/`stop`), rule inspection and runtime patches, approval resolution (`allow_once`, `allow_run`, `promote_rule`, `refuse`), State inspection and sign-in triggers, and capture export.
- **Event stream (WebSocket or SSE):** pending approvals, *person* sign-in requests, budget/limit ticks, State session health changes, blocked-host alerts, and run completion.

Build C3's local web page as a thin client over this API. When The Orchestrator arrives, it consumes the exact same API directly.

### 2. Clarify the two roles: Agent Driver vs. Browser Executor

The design makes `wasms-constructor` a passive MCP server driven by an external coding harness (Claude Code). When The Orchestrator web app clicks *"Start Exploratory Scan"*, something has to drive the LLM loop. Meanwhile, the Phases section describes The Orchestrator calling `wasms-constructor` directly as *"a browser-based executor beside `http-engine`."*

Those are two distinct modes:

- **Mode A — Autonomous exploration:** The Orchestrator starts a `wasms-constructor` daemon and launches a containerized **Agent Runner** (LLM loop connected only to `wasms-constructor` MCP, `wasms mcp`, and its model provider).
- **Mode B — Deterministic browser execution:** The Orchestrator calls `wasms-constructor`'s Operator API directly (no LLM) to execute a browser login workflow or refresh an expired SSO session.

**Recommendation.** Document this boundary explicitly so `wasms-constructor` stays focused as the **policy-enforced browser/proxy daemon** (MCP surface for agents + Control API for The Orchestrator), while the LLM loop lives in a separate Orchestrator-managed Agent Runner.

### 3. Add Operator-only session export for `http-scan-engine` handoff

A key reason to run `wasms-constructor` and `http-scan-engine` under the same Orchestrator is using Playwright + *person* sign-in to clear SSO/MFA/CAPTCHA flows, then handing the resulting session to `http-scan-engine` via `jobs.updateSessionSlot`. Currently, live sessions stay locked inside `wasms-constructor`'s browser contexts.

**Recommendation.** Expose an operator-only Control API method (strictly unreachable with the agent token) to export or refresh a State's active session material (cookies, observed auth headers, configured `localStorage`/`sessionStorage` keys, and CSRF tokens) in a shape The Orchestrator can translate into `http-scan-engine` `SessionSlotUpdate`s.

### 4. Avoid mutating `engagement.yaml` in place for *always allow*

The design states that the scope file is read at startup from outside the agent's working folder, while clicking *always allow* on the web page writes back to the scope file.

In an Orchestrator that owns engagement configuration in its own store, a worker daemon mutating a local YAML file creates split-brain state.

**Recommendation.** Treat runtime config as immutable from the daemon's perspective (passed at startup or via the Operator Control API). When an operator clicks *always allow*, apply the rule in memory for the active run and emit a structured rule-patch event over the Operator API. The standalone CLI wrapper can persist that patch back to `engagement.yaml`; The Orchestrator persists it to its own engagement database.

### 5. Decouple HAR handoff from shared local paths and align HAR metadata across repos

`save_capture` currently writes a HAR file to the run folder and returns its filesystem path for `wasms mcp`. That assumes both servers share identical filesystem paths, which complicates container isolation (C3) and remote Orchestrator workers.

Additionally, `docs/design.md` flags that WASMS's HAR importer does not yet read State from custom HAR fields, and `http-scan-engine`'s `results.exportHar` also produces HAR 1.2 entries with attribution for WASMS.

**Recommendation.**
- Standardize the custom HAR extension fields (`state`, `discoveryMethod`, provenance/run ID) across **WASMS**, **`wasms-constructor`**, and **`http-scan-engine`** before C1 so all three share one schema.
- Support fetching saved HARs over the Operator Control API (or via a documented shared artifact volume / URI convention) so containerization in C3 does not break `save_capture` → `wasms mcp`.

---

## Security and proxy enforcement edge cases

### 6. Agent can abuse the `signing_in` rule bypass window

Two rules interact dangerously:
- *"The requests of a State that is signing in are allowed on target hosts, so the password rule does not block the login itself."*
- *"Sign-in (identity providers): Open only while that State is signing in."*

Because `sign_in` is an agent-callable MCP tool, a prompt-injected agent could call `sign_in` (especially for a `person` State that remains in `signing_in` while waiting for the operator) and concurrently issue `send_request` or `browser_*` calls for that State while rules are relaxed.

**Recommendation.** While a State is in `signing_in`, reject **all** agent MCP calls (`browser_*`, `send_request`, `crawl`) targeting that State via a per-State lock. Only the constructor's internal form-fill driver or the authenticated human operator may drive the browser context until `signing_in` completes. For form sign-in, narrow the target-host bypass to the login sequence rather than lifting all rules broadly.

### 7. Agent container must not have network routes to the per-State proxy ports

Under *Keeping the agent inside the fence*, the container option states: *"Alternatively it runs in a container whose only routes lead to the proxy, the two MCP servers and its model provider."*

If the agent container can connect directly to the per-State proxy ports, it can impersonate any State (bypassing MCP tool restrictions, `signing_in` locks, and tool-level logging).

**Recommendation.** Keep the per-State proxy listeners bound strictly to `wasms-constructor`'s own loopback/network namespace. The agent container's allowed egress should be **only**:
1. `wasms-constructor`'s MCP endpoint (with the agent token),
2. `wasms mcp`, and
3. its model provider API.

### 8. Close non-HTTP browser egress vectors (DNS, QUIC, WebRTC)

The 9-vector test verified HTTP/HTTPS/WebSocket egress through the proxy, but Chromium can still leak traffic outside an HTTP proxy via:
- direct DNS prefetching/resolution,
- QUIC / HTTP/3 over UDP, and
- WebRTC STUN/TURN UDP probes.

**Recommendation.** Launch Chromium with proxy-forcing flags (e.g., `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"`, disabling QUIC, and disabling non-proxied WebRTC UDP) and enforce outbound TCP/UDP egress rules at the container level in C3. Add at least DNS and WebRTC leak checks to C1/C3 automated tests.

### 9. Rule classification and parser-differential bypasses

- **Unparseable bodies when `other writes: allow`:** The design classifies an unparseable body as a `write`. On test targets where `other writes` is `allow`, a `POST` with `Content-Type: text/plain` carrying a JSON payload containing `"role": "admin"` (which many frameworks still parse) will skip `bodyField: [role, ...]` and fall through to `allow`. Give unparseable bodies their own explicit match condition (defaulting to `ask`) rather than treating them identically to parsed writes.
- **GraphQL edge cases:** Explicitly handle **Automatic Persisted Queries (APQ)** (no `query` string in body—classify fail-closed as `write`), `GET /graphql?query=...`, and AST-level parsing (not regex) for GraphQL inline input objects, fragments, and aliases.
- **Unlisted Assets (`allowUnlistedAssets: true`):** Define how the proxy identifies browser asset requests (use `Sec-Fetch-Dest` in `{script, style, font, image}` and `Sec-Fetch-Mode != navigate`, rather than URL extensions, which break on modern CDNs). Ensure the SSRF / private-IP / cloud-metadata check applies to **Assets and Sign-in hosts as well as Targets**, and re-check host group and resolved IP on every redirect hop.

### 10. Verify `mockttp` IP pinning, streaming, and body caps early in C1

- **DNS / IP pinning:** Clarify *"resolves each host once"* to mean **once per connection** (resolve → validate IP against metadata/private-range rules including IPv6-mapped IPv4 `::ffff:169.254.169.254`, link-local, and CGNAT → connect directly to that IP with proper TLS SNI), rather than caching one IP for the whole engagement (which breaks rotating CDN/LB IPs). Verify in C1 that `mockttp` honors a custom pinned `lookup` for **both** HTTPS requests and WebSocket upgrades.
- **Memory & streaming safety:** `mockttp` buffers bodies when inspecting/recording. Specify max body size limits and streaming passthrough for SSE (`text/event-stream`) and large binary downloads so one endpoint cannot hang or OOM the single Node process.

---

## Workflow, approval, and session mechanics

### 11. Approval retry matching and async Orchestrator UX

Holding an `ask` request for a few seconds and then refusing it works well for `send_request`, but has two gaps:

1. **Browser-initiated mutations:** When `browser_click` triggers a mutation that gets refused after a few seconds, the SPA enters an error state; approving it later doesn't let the agent cleanly "send it again" without replaying the UI flow.
2. **Matching key for *allow once*:** When the agent retries an approved request 30 seconds later, volatile fields (`Idempotency-Key`, CSRF token, timestamp, or HMAC signature) will differ. The design needs an explicit normalized approval key (e.g., State + method + host + path + GraphQL/SOAP operation + body field names/structure) so *allow once* neither breaks on legitimate retries nor becomes overly broad.
3. **Async operator workflow:** In The Orchestrator, an operator may kick off a scan and return minutes later. Support an optional `pause_run_on_ask` policy alongside `fail_fast_and_queue` so the agent does not finish and exit while approvals are still pending.

### 12. Capture in-memory SPA tokens from proxy traffic, not only `localStorage`

Many SPAs (Auth0, MSAL, OIDC-client) store short-lived access tokens strictly in JS memory or `sessionStorage`, never in `localStorage`. Because the proxy already observes every authenticated browser request for that State, `wasms-constructor` can passively cache the latest observed `Authorization` (or configured custom auth header) per State from proxy traffic and inject it into `send_request` automatically.

### 13. Enforce a read-only proxy mode during `crawl`

During `crawl`, temporarily switching the proxy policy for that State to **read-only** (refusing all writes automatically) guarantees safety even if navigating to a URL or triggering SPA bootstrap code fires an unexpected `POST`/`DELETE`. For SPAs, extracting candidate routes from loaded JS bundles and exposed source maps during `crawl` will recover far more routes than `<a href>` link-following alone.

### 14. Re-check the `@playwright/mcp` `0.0.x` coupling before C1

`wasms-constructor` exposes only 9 of `@playwright/mcp`'s 25 tools and already wraps each one to add `state`, random data markers, and error handling. Pinning a `0.0.x` package and pre-release Playwright solely for those 9 wrappers is brittle. Validate in C1 whether `@playwright/mcp` has a supported public multi-context API—or whether owning 9 thin handlers directly on stable `playwright` + `locator.ariaSnapshot()` is simpler and more durable.

---

## Input on "Decisions needed"

1. **Person sign-in (window vs. streamed view):** Start with a **local headed window** if The Orchestrator runs locally on the operator's workstation (preserves passkeys, security keys, and password managers). Before building a streamed remote view, consider adding a **Playwright `storageState` / session-import** endpoint on the Operator Control API so an operator can authenticate in their own local browser (with passkeys) and import the session into a containerized or remote `wasms-constructor`.
2. **`@wasms` packages:** Publishing `@wasms/core` and `@wasms/materialize` works once schemas settle; while actively iterating across WASMS, `wasms-constructor`, and The Orchestrator, GitHub Packages or pinned git/tarball dependencies may avoid unnecessary npm release churn.
3. **Default for writes:** Agree with `allow` only for explicit local test targets and `ask` everywhere else, plus automatic read-only proxy enforcement during `crawl`.
4. **Wordlist route guessing:** Agree with keeping it off by default with its own budget in `crawl`, and keep it lightweight (`robots.txt`, sitemaps, JS bundle route extraction, small opt-in list). Leave heavier wordlist brute-forcing (`wordlist-gen` + `http-scan-engine`) to The Orchestrator so `wasms-constructor` stays out of scanner scope.
