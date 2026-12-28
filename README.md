# wasms-constructor

Lets a language model explore a running web application and record what it exposes, for building a [WASMS](https://github.com/ryarmst/Web-Application-Surface-Area-Specification) model. The model gets a browser and a request tool for each test identity (a *State*). Everything they send goes through one proxy, which applies rules set by a person.

The [design](docs/design.md) explains why it is built this way. Phase C1 is built. **Use it on local test applications only:** approvals, the web page and the container setup come in C3.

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

## What it writes

Everything goes to `runs/<name>/` beside the engagement file, readable only by you.

| File | Holds |
| --- | --- |
| `001-alice.har` | Traffic of one State since the last save, target hosts only. Import it with `wasms import har`. |
| `001-alice.context.jsonl` | One line for each entry of the HAR file: State, who sent it, the tool that caused it, and the script position |
| `scripts/` | Every script the browser loaded, named by the hash of its content, with an index |
| `log.jsonl` | Tool calls, requests, refusals, sign-ins, person requests and WebSocket messages |
| `sessions/`, `tokens.json` | Sessions and access tokens, reused after a restart |

HAR files contain the test passwords and codes that were sent. Use accounts made for testing.

## Limits of this version

- A rule that says `ask` refuses. There is no way to approve a request yet, other than changing the rule and restarting.
- `signIn: person` (SSO, passkeys) is not built.
- A harness with a shell can go around the proxy and read the run folder. The rules hold for what this tool sends, not for what the harness sends.
- `wasms import har` guesses the State of an entry from its cookies. The context file has the right one.
- Script positions are missing for requests from workers and for the first requests of a new window.

## Test it

```bash
npm run typecheck && npm test
```

`test/fence.test.ts` is the exit test of C1: each way a page can send a request, and what must not get out.
