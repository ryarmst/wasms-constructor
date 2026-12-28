# wasms-constructor

Lets a language model explore a running web application and record what it exposes, for building a [WASMS](https://github.com/ryarmst/Web-Application-Surface-Area-Specification) model. The model gets a browser and a request tool for each test identity (a *State*). Everything they send goes through one proxy, which applies rules set by a person.

The [design](docs/design.md) explains why it is built this way. Phases C1 and C2 are built, except computed sign-in. **Use it on local test applications only:** approvals, the web page and the container setup come in C3.

## Run it

Needs Node 22.13 or later.

```bash
npm install && npx playwright install chromium && npm run build
```

Copy [`examples/shopfront.yaml`](examples/shopfront.yaml), set the target and the States, and put the passwords in a `secrets.yaml` beside it that only you can read. Then start it:

```bash
node dist/cli.js up engagement.yaml
```

It prints the command that adds it to Claude Code. The agent also needs `wasms mcp`, to hold the model.

When a sign-in needs a person, the request appears in the terminal. Answer it from a second one, which reads the code without showing it:

```bash
node dist/cli.js answer engagement.yaml <id>
```

| Option | Does |
| --- | --- |
| `--port <n>` | Uses another port than 4747. Give the same one to `answer` and `requests`. |
| `--show-browser` | Shows the browser windows |
| `WASMS_CONSTRUCTOR_CHROMIUM` | Path of a Chromium to use instead of Playwright's |

## Discover what the traffic does not show

The agent gets three tools for this. [The agent guide](docs/agent-guide.md) is the whole method, and the server also offers it as the prompt `guide`.

| Tool | Does |
| --- | --- |
| `crawl` | Opens links as a State. Clicks nothing, sends no form, and the State is read-only meanwhile. |
| `analyze` | Reads the collected scripts and answers without a model, and fetches scripts that were named but not loaded |
| `leads` | Lists, adds and settles what may exist and is not confirmed yet |

`analyze` also works on a recording from any tool, without sending anything:

```bash
node dist/cli.js analyze capture.har --out leads/
```

The recording needs the bodies of the scripts. Requests to the host with the most entries count as the application.

## What it writes

Everything goes to `runs/<name>/` beside the engagement file, readable only by you.

| File | Holds |
| --- | --- |
| `001-alice.har` | Traffic of one State since the last save, target hosts only. Import it with `wasms import har`. |
| `001-alice.context.jsonl` | One line for each entry of the HAR file: State, who sent it, the tool that caused it, and the script position |
| `scripts/` | Every script the browser loaded, named by the hash of its content, with an index |
| `leads.jsonl` | Leads, one line per change. The last line of an id counts. |
| `client.json` | From the last analysis: routes, storage, message listeners, sinks and bundles for WASMS's `client` block, keys (shortened), other hosts, and places that were not worked out |
| `log.jsonl` | Tool calls, requests, refusals, sign-ins, person requests and WebSocket messages |
| `sessions/`, `tokens.json` | Sessions and access tokens, reused after a restart |

HAR files contain the test passwords and codes that were sent. Use accounts made for testing.

## Limits of this version

- A rule that says `ask` refuses. There is no way to approve a request yet, other than changing the rule and restarting.
- `signIn: person` (SSO, passkeys) and computed sign-in are not built.
- `analyze` reads scripts without running them. It misses addresses that come from configuration or an answer, and lists the places it gave up on. It does not follow what a data-fetching library later passes to a request, so some bodies are missing.
- Very large front ends take long: about 30 seconds and 2.5 GB of memory for 28 MB of scripts. Reading stops after 60 seconds and says that the results are incomplete. Single scripts over 12 MB are left out.
- A harness with a shell can go around the proxy and read the run folder. The rules hold for what this tool sends, not for what the harness sends.
- `wasms import har` guesses the State of an entry from its cookies. The context file has the right one.
- Script positions are missing for requests from workers and for the first requests of a new window.

## Test it

```bash
npm run typecheck && npm test
```

`test/cover.test.ts` covers C2. `test/fence.test.ts` is the exit test of C1: each way a page can send a request, and what must not get out.
