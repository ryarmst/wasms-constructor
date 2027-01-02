// The operator's page. The application and the agent write much of what it shows, so text is only ever set as text.
const $ = (id) => document.getElementById(id);
const KEY = "operator-token";
const LOG_LINES = 400;
const NOISE = new Set(["request", "from-cache", "websocket-message", "tool-done", "secret"]);

/** Characters that change how a line reads without being seen are written out. */
const show = (text) => String(text ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function make(tag, { text, className, ...rest } = {}, ...children) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = show(text);
  if (className) e.className = className;
  Object.assign(e, rest);
  e.append(...children.filter(Boolean));
  return e;
}
const WHAT = { code: "a code is needed", act: "something to do", "sign-in": "sign in" };
const DONE = { code: "Give the code", act: "Done", "sign-in": "I am signed in" };
const button = (text, onclick, className = "") => make("button", { text, type: "button", className, onclick });

/** Keeps what is there for the same key, so that a code being typed or a button being clicked is not replaced. */
function sync(container, items, keyOf, create, update = () => {}) {
  const old = new Map([...container.children].map((e) => [e.dataset.key, e]));
  items.forEach((item, i) => {
    const key = keyOf(item);
    let e = old.get(key);
    old.delete(key);
    if (!e) {
      e = create(item);
      e.dataset.key = key;
    }
    if (container.children[i] !== e) container.insertBefore(e, container.children[i] ?? null);
    update(e, item);
  });
  for (const e of old.values()) e.remove();
}

// The token comes in the part of the address that browsers do not send, and does not stay there.
const given = new URLSearchParams(location.hash.slice(1)).get("token");
if (given) {
  sessionStorage.setItem(KEY, given);
  history.replaceState(null, "", location.pathname);
}
const headers = () => ({ authorization: `Bearer ${sessionStorage.getItem(KEY)}` });

function problem(text) {
  $("problem").textContent = show(text);
  $("problem").hidden = !text;
}

async function act(path, body) {
  try {
    const r = await fetch(path, { method: "POST", headers: { ...headers(), "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = await r.json();
    problem(r.ok ? "" : answer.error);
    if (r.ok) render(answer.state);
    return r.ok;
  } catch {
    problem("The constructor does not answer.");
    return false;
  }
}

// ---- Waiting for you ----

function personCard(r) {
  const value = make("input", { autocomplete: "one-time-code", required: true, ariaLabel: `Code for ${r.state}` });
  const form = make("form", { className: "row" }, r.kind === "code" && value, make("button", { text: DONE[r.kind], className: "main" }), (r.kind === "sign-in" || (r.kind === "act" && r.raisedBy === "agent" && current.canShow)) && button("Show the window", () => act("/window", { state: r.state })), button("Refuse", () => act("/requests", { id: r.id, refuse: true }), "danger"), make("span", { className: "quiet left" }));
  form.onsubmit = (e) => {
    e.preventDefault();
    void act("/requests", { id: r.id, value: value.value });
  };
  const card = make("div", { className: "card" }, make("h3", { text: `${r.state}: ${WHAT[r.kind]} on ${r.host}` }), make("p", { text: r.raisedBy === "agent" ? `The agent says: ${r.question}` : r.question }));
  if (r.hasPicture)
    void fetch(`/pictures/${r.id}`, { headers: headers() }).then(async (p) => {
      if (!p.ok) return;
      const src = URL.createObjectURL(await p.blob());
      form.before(make("img", { src, alt: `The page of ${r.state} when this was asked`, onload: () => URL.revokeObjectURL(src) }));
    }).catch(() => {});
  card.append(form, make("p", { className: "quiet blocked", hidden: true }));
  return card;
}

function updatePerson(card, r) {
  card.dataset.expires = r.expires;
  const note = card.querySelector(".blocked");
  note.hidden = !r.blocked.length;
  note.textContent = show(`Blocked in the window: ${r.blocked.join(", ")}. If the sign-in needs them, add them to scope.signIn in the engagement file and start again. Hosts of scripts and pictures alone can be allowed here when a card asks for them.`);
}

function countDown() {
  for (const e of document.querySelectorAll("[data-expires]")) {
    const s = Math.max(0, Math.round((Number(e.dataset.expires) - Date.now()) / 1000));
    e.querySelector(".left").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
  }
}

const describeRule = (r) => `${Object.entries(r.match).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(", ") || "everything"}: ${r.then}`;

function approvalItem(a) {
  const item = make("div", { className: "item" }, make("div", { className: "address", text: `${a.state}: ${a.method} ${a.url}` }));
  item.append(make("div", { className: "quiet seen" }));
  if (a.headers.length) item.append(make("pre", { text: a.headers.join("\n") }));
  if (a.body) item.append(make("pre", { text: a.body }));
  if (a.hidden) item.append(make("p", { text: `${a.hidden} more bytes are not shown.` }));
  if (a.anyValue.length) item.append(make("p", { className: "quiet", text: `May have any value: ${a.anyValue.join(", ")}` }));
  return item;
}

function approvalCard() {
  const card = make("div", { className: "card" }, make("h3"), make("div", { className: "items" }));
  const choose = (choice) => () => {
    if (choice === "always" && !confirm(`This rule goes before all others. It covers every State, every query and every body:\n\n${card.rules.join("\n")}`)) return;
    void act("/approvals", { ids: card.ids, choice });
  };
  card.buttons = [button("Allow once", choose("once"), "main"), button("Allow for this run", choose("run")), button("Always allow", choose("always")), button("Refuse", choose("refuse"), "danger")];
  card.append(make("div", { className: "row" }, ...card.buttons));
  return card;
}

function updateApproval(card, group) {
  const ids = group.map((a) => a.id);
  const [first] = group;
  card.querySelector("h3").textContent = show(`${first.operations.join(", ") || `${first.method} ${new URL(first.url).pathname}`}: ${first.rule}`);
  sync(card.querySelector(".items"), group, (a) => a.id, approvalItem, (e, a) => (e.querySelector(".seen").textContent = `${a.kinds.join(", ")}, from ${show(a.how)}, asked ${a.count} time${a.count > 1 ? "s" : ""}`));
  // A request that joins the card just before a click must not be decided unseen.
  if (card.ids && ids.some((id) => !card.ids.includes(id))) {
    for (const b of card.buttons) b.disabled = true;
    setTimeout(() => card.buttons.forEach((b) => (b.disabled = false)), 1200);
  }
  card.ids = ids;
  card.rules = [...new Set(group.map((a) => a.always && describeRule(a.always)))];
  card.buttons[2].hidden = card.rules.includes(undefined);
}

const hostCard = (h) => make("div", { className: "card" }, make("h3", { text: `Load files from ${h.host}?` }), make("p", { className: "quiet", text: `Pages of the application ask for scripts, styles or pictures there. It gets no cookies, but a page can put data into the address, for example ${h.example}` }), make("div", { className: "row" }, button("Allow for this run", () => act("/hosts", { host: h.host, allow: true }), "main"), button("Refuse", () => act("/hosts", { host: h.host, allow: false }), "danger")));

// ---- The rest ----

const lines = (container, texts) => sync(container, texts.map((text, i) => ({ text, i })), (x) => `${x.i} ${x.text}`, (x) => make("li", { text: x.text }));

function stateRow(s) {
  const row = make("tr", {}, make("td", { text: s.name }), make("td"), make("td"), make("td"), make("td", {}, (s.signIn === "form" || s.signIn === "person") && button("Sign in", () => act("/sign-in", { state: s.name }), "sign-in"), button("Take over", () => act("/take-over", { state: s.name }), "take"), button("Show the window", () => act("/window", { state: s.name }), "window"), button("Hand back", () => act("/hand-back", { state: s.name }), "hand main")));
  const back = button("Take back", () => confirm(`Take ${s.name} back? The scan is not told, and the State has to sign in again.`) && act("/loans/return", { id: back.dataset.loan, drop: true }), "back danger");
  row.lastChild.append(back);
  return row;
}

let current;
function render(s) {
  current = s;
  $("name").textContent = show(s.name);
  const protections = Object.entries(s.protections);
  const off = protections.filter(([, on]) => !on);
  $("status").textContent = s.paused ? (s.loans.length ? "Paused: nothing is sent from here. Scans go on." : "Paused: nothing is sent") : off.length ? `Running without ${off.length === protections.length ? "protections" : off.map(([name]) => name).join(", ")}` : "Running";
  $("status").className = s.paused ? "bad" : "";
  $("pause").textContent = s.paused ? "Resume" : "Pause";
  $("pause").hidden = $("stop").hidden = $("main").hidden = false;
  $("enter").hidden = true;

  const open = s.approvals.filter((a) => a.status === "open");
  const groups = [...Map.groupBy(open, (a) => a.group)];
  sync($("requests"), s.requests, (r) => r.id, personCard, updatePerson);
  sync($("hosts"), s.hosts, (h) => h.host, hostCard);
  sync($("approvals"), groups, ([key]) => key, approvalCard, (e, [, group]) => updateApproval(e, group));
  const waiting = s.requests.length + s.hosts.length + groups.length;
  $("nothing").hidden = waiting > 0;
  document.title = `${waiting ? `(${waiting}) ` : ""}${s.name}`;
  countDown();

  sync($("states"), s.states, (x) => x.name, stateRow, (e, x) => {
    const [, owner, session, unsaved] = e.children;
    const loan = s.loans.find((l) => l.state === x.name);
    owner.textContent = loan ? show(`a scan${loan.for ? ` (${loan.for})` : ""} until ${new Date(loan.expires).toLocaleTimeString()}${loan.status === "waiting" ? ", signing in" : ""}`) : x.owner === "person" && x.window ? "you, in its window" : x.owner;
    const back = e.querySelector(".back");
    back.hidden = !loan || loan.status === "returning";
    if (loan) back.dataset.loan = loan.id;
    session.textContent = show(x.signIn ? `${x.session}${x.detail ? ` (${x.detail})` : ""}` : "no sign-in");
    unsaved.textContent = x.unsaved;
    const taken = x.owner === "person" && x.window && !s.requests.some((r) => r.state === x.name);
    e.querySelector(".hand").hidden = e.querySelector(".window").hidden = !taken;
    const take = e.querySelector(".take");
    take.hidden = !s.canShow || x.owner !== "agent";
    take.disabled = s.paused;
    const signIn = e.querySelector(".sign-in");
    if (signIn) signIn.disabled = x.owner !== "agent" || s.paused;
  });
  $("used").textContent = `${s.used.total} of ${s.limits.total} requests, ${s.used.writes} of ${s.limits.writes} writes, and ${s.used.files} files that are not counted${s.leftAlone.map((h) => `. ${h.host} answered ${h.status} and is left alone for ${h.seconds} seconds`).join("")}`;

  sync($("protections"), protections, ([name]) => name, ([name]) => {
    const box = make("input", { type: "checkbox" });
    // The box shows what holds, and not what was asked for.
    box.onchange = async () => (await act("/protections", { [name]: box.checked })) || (box.checked = current.protections[name]);
    return make("li", {}, make("label", {}, box, `${name}: `, make("span", { className: "quiet", text: s.aboutProtections[name] })));
  }, (e, [, on]) => (e.querySelector("input").checked = on));
  $("protect-all").disabled = !off.length;
  $("protect-none").disabled = off.length === protections.length;

  const { scope } = s;
  lines($("targets"), [...scope.targets.map((t) => `${t.origin}${t.paths ? ` only ${t.paths.join(", ")}` : ""}`), ...(scope.signIn.length ? [`While signing in: ${scope.signIn.join(", ")}`] : []), ...(scope.assets.length ? [`Files only: ${scope.assets.join(", ")}`] : []), ...(scope.until ? [`Until ${new Date(scope.until).toLocaleString()}`] : [])]);
  lines($("exclusions"), scope.exclusions.length ? scope.exclusions.map((e) => `${[e.method, e.path ?? e.url, e.operation && `operation ${e.operation}`].filter(Boolean).join(" ")}: ${e.reason}${e.fromModel ? " (from the model)" : ""}`) : ["Nothing"]);

  sync($("rules"), s.rules.map((rule, i) => ({ rule, i })), (x) => `${x.i} ${JSON.stringify(x.rule)}`, ({ rule, i }) => {
    const then = make("select", { ariaLabel: `What the rule ${rule.name} does` }, ...["allow", "ask", "refuse"].map((v) => make("option", { text: v, value: v, selected: v === rule.then })));
    then.onchange = async () => {
      then.disabled = true;
      // The version is that of the rules on the screen, so a rule added meanwhile is not lost.
      if (!(await act("/rules", { rules: current.rules.map((r, k) => (k === i ? { ...r, then: then.value } : r)), version: current.rulesVersion }))) then.value = rule.then;
      then.disabled = false;
    };
    return make("li", {}, then, ` ${show(rule.name)} `, make("code", { className: "quiet", text: JSON.stringify(rule.match) }));
  });

  const names = { once: "allowed once", run: "allowed for this run", always: "always allowed, by the first rules", refused: "refused", used: "allowed once, sent" };
  $("undecided").hidden = s.approvals.some((a) => a.status !== "open");
  sync($("decided"), s.approvals.filter((a) => a.status !== "open"), (a) => `${a.id} ${a.status}`, (a) => make("li", {}, make("span", { className: "address", text: `${a.state}: ${a.method} ${a.url}` }), ` ${names[a.status]} `, a.status === "run" && button("Refuse from now on", () => act("/approvals", { ids: [a.id], choice: "refuse" })), a.status === "refused" && button("Allow once", () => act("/approvals", { ids: [a.id], choice: "once" }))));
}

let log = [];
function addLog(entry) {
  log.push(entry);
  if (log.length > LOG_LINES) log.shift();
  if ($("all").checked || !NOISE.has(entry.type)) line(entry);
}
function line({ at, type, scope: _, ...rest }) {
  const list = $("log");
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
  const text = Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
  list.append(make("li", { className: /refused|failed/.test(type) ? "refused" : "", text: `${new Date(at).toLocaleTimeString()} ${type} ${text.slice(0, 500)}` }));
  if (list.children.length > LOG_LINES) list.firstChild.remove();
  if (atEnd) list.scrollTop = list.scrollHeight;
}
$("all").onchange = () => {
  $("log").replaceChildren();
  for (const entry of log) if ($("all").checked || !NOISE.has(entry.type)) line(entry);
};

$("pause").onclick = () => act("/run", { action: current.paused ? "resume" : "pause" });
const protectAll = (on) => act("/protections", Object.fromEntries(Object.keys(current.protections).map((name) => [name, on])));
$("protect-all").onclick = () => protectAll(true);
$("protect-none").onclick = () => protectAll(false);
$("stop").onclick = () => confirm("Stop the constructor? Traffic that is not saved yet is saved. Sessions stay for the next start.") && act("/run", { action: "stop" });
$("narrow").onsubmit = async (e) => {
  e.preventDefault();
  if (await act("/scope", { exclude: [{ path: $("exclude-path").value, reason: $("exclude-reason").value }] })) e.target.reset();
};
$("enter").onsubmit = (e) => {
  e.preventDefault();
  sessionStorage.setItem(KEY, $("token").value.trim());
  problem("");
  void watch();
};
setInterval(countDown, 1000);

/** Requests are held for a person only while the page can be seen. */
let running;
async function watch() {
  running?.abort();
  const mine = (running = new AbortController());
  while (!mine.signal.aborted) {
    try {
      const r = await fetch(`/events${document.visibilityState === "visible" ? "?attended" : ""}`, { headers: headers(), signal: mine.signal });
      if (r.status === 401) {
        $("enter").hidden = false;
        $("main").hidden = true;
        $("status").textContent = "Not connected";
        if (sessionStorage.getItem(KEY)) problem("This token does not fit. A new run folder has a new one.");
        return sessionStorage.removeItem(KEY);
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      // The server begins with the latest lines again.
      log = [];
      $("log").replaceChildren();
      let rest = "";
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const parts = (rest + value).split("\n");
        rest = parts.pop();
        for (const p of parts) {
          if (!p) continue;
          const message = JSON.parse(p);
          if (message.type === "state") render(message.state);
          else addLog(message.entry);
        }
      }
    } catch (err) {
      if (mine.signal.aborted) return;
      console.error(err);
    }
    $("status").textContent = "The constructor does not answer";
    $("status").className = "bad";
    await new Promise((done) => setTimeout(done, 1500));
  }
}
document.addEventListener("visibilitychange", () => sessionStorage.getItem(KEY) && void watch());
void watch();
