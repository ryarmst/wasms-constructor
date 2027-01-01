// Parsing, scopes and modules of scripts. Nothing here ever runs a script.
import { parse } from "acorn";

/** An acorn node, with the parent and scope that `load` adds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Node = any;

export interface Binding {
  /** Every value the name is given. `import` and `param` have none here. */
  defs: Node[];
  /** Values added with `+=`. */
  appended: Node[];
  /** Members assigned later: `api.list = ...`. */
  props: Map<string, Node[]>;
  /** Parameters that calls add to it: `url.searchParams.set("page", x)`. */
  params: Array<{ name: Node; value: Node }>;
  param?: { fn: Node; index: number; path: string[]; fallback?: Node };
  import?: { module: Module; from: string; name: string };
}

export interface Scope {
  parent?: Scope;
  fn: Node;
  names: Map<string, Binding>;
  module: Module;
}

export interface Module {
  /** Where it was loaded from, without the query. That of a script in a page is the page with `#script-1`. */
  url: string;
  source: string;
  root: Node;
  /** ES exports: a local name, a value, or a name in another module. */
  exports: Map<string, { node?: Node; from?: string; name?: string }>;
  stars: string[];
  top: Scope;
}

/** An address as scripts are known by. */
export const scriptKey = (url: string) => (/#script-\d+$/.test(url) ? url : url.split(/[?#]/)[0]!);

/** Names that belong to the browser, whatever is assigned to them. */
const BROWSERS = /^(location|document|window|self|top|parent|opener|name|status|event|history|navigator|fetch|XMLHttpRequest|on[a-z]+)$/;

/**
 * Lets scripts see what others declare outside of any function, as in a browser.
 * An ES module declares nothing for others. The first of several with one name counts.
 */
export function shareGlobals(modules: Module[]) {
  const names = new Map<string, Binding>();
  for (const m of modules) {
    if (m.root.body.some((n: Node) => /^(Import|Export)\w*Declaration$/.test(n.type))) continue;
    for (const [name, b] of m.top.names) if (!names.has(name)) names.set(name, b);
  }
  // `window.api = ...` in any of them.
  for (const m of modules) for (const n of walk(m.root)) {
    if (n.type !== "AssignmentExpression" || n.operator !== "=") continue;
    const { left } = n;
    const own = left.type === "MemberExpression" && left.object.type === "Identifier" && /^(window|globalThis|self)$/.test(left.object.name) && !lookup(left.object.scope, left.object.name) ? keyName(left) : left.type === "Identifier" && !BROWSERS.test(left.name) && !lookup(left.scope, left.name) ? left.name : undefined;
    if (own && !BROWSERS.test(own) && !names.has(own)) names.set(own, { ...newBinding(), defs: [n.right] });
  }
  for (const m of modules) m.top.parent = { fn: m.root, names, module: m };
}

export const isFunction = (n: Node) => n?.type === "FunctionExpression" || n?.type === "ArrowFunctionExpression" || n?.type === "FunctionDeclaration";
export const isClass = (n: Node) => n?.type === "ClassExpression" || n?.type === "ClassDeclaration";

const NO_NODES: Node[] = [];

/** The nodes directly below one. Kept, since a script is walked several times. */
export function children(node: Node): Node[] {
  if (node.below) return node.below;
  let below = NO_NODES;
  const add = (v: Node) => void (below === NO_NODES ? (below = [v]) : below.push(v));
  for (const key in node) {
    if (key === "parent" || key === "scope" || key === "module") continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const v of value) if (v && typeof v.type === "string") add(v);
    } else if (value && typeof value.type === "string") add(value);
  }
  return (node.below = below);
}

/** A node and everything below it, in the order of the source. */
export function* walk(node: Node): Generator<Node> {
  const stack = [node];
  while (stack.length) {
    const next = stack.pop();
    yield next;
    const below = children(next);
    for (let i = below.length - 1; i >= 0; i--) stack.push(below[i]);
  }
}

/** The name of a property key or of a member access, when it is fixed. */
export function keyName(node: Node): string | undefined {
  const key = node.type === "MemberExpression" ? node.property : node.key;
  if (!key) return undefined;
  if (!node.computed && key.type === "Identifier") return key.name;
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
  if (key.type === "Literal") return String(key.value);
  return undefined;
}

const newBinding = (): Binding => ({ defs: [], appended: [], props: new Map(), params: [] });

function declare(scope: Scope, name: string): Binding {
  let b = scope.names.get(name);
  if (!b) scope.names.set(name, (b = newBinding()));
  return b;
}

export function lookup(scope: Scope | undefined, name: string): Binding | undefined {
  for (let s = scope; s; s = s.parent) {
    const b = s.names.get(name);
    if (b) return b;
  }
  return undefined;
}

/** Declares the names of a pattern. A destructured name remembers which member it holds. */
function declarePattern(pattern: Node, on: (name: string, path: string[], fallback?: Node) => void, path: string[] = [], fallback?: Node): void {
  if (!pattern) return;
  if (pattern.type === "Identifier") on(pattern.name, path, fallback);
  else if (pattern.type === "AssignmentPattern") declarePattern(pattern.left, on, path, pattern.right);
  else if (pattern.type === "RestElement") declarePattern(pattern.argument, on, [...path, "..."]);
  else if (pattern.type === "ArrayPattern") pattern.elements.forEach((e: Node, i: number) => declarePattern(e, on, [...path, String(i)]));
  else if (pattern.type === "ObjectPattern") for (const p of pattern.properties) p.type === "RestElement" ? declarePattern(p, on, path) : declarePattern(p.value, on, [...path, keyName(p) ?? "?"]);
}

/** A member of a value, as a node that the evaluator can follow. */
function member(object: Node, path: string[], at: Node): Node {
  return path.reduce((o, name) => ({ type: "MemberExpression", object: o, property: { type: "Identifier", name }, computed: false, start: at.start, end: at.end, scope: at.scope, module: at.module, parent: at.parent }), object);
}

/** The added parts of `x = x + "..." + y`. */
function addedTo(name: string, value: Node): Node[] {
  const added: Node[] = [];
  let first = value;
  for (; first.type === "BinaryExpression" && first.operator === "+"; first = first.left) added.unshift(first.right);
  return first.type === "Identifier" && first.name === name ? added : [];
}

export class ScriptError extends Error {}

export function load(url: string, source: string): Module {
  let root: Node;
  const options = { ecmaVersion: "latest", allowReturnOutsideFunction: true, allowHashBang: true, allowAwaitOutsideFunction: true } as const;
  try {
    root = parse(source, { ...options, sourceType: "module" });
  } catch {
    try {
      root = parse(source, { ...options, sourceType: "script" });
    } catch (err) {
      throw new ScriptError(`does not parse: ${(err as Error).message.slice(0, 200)}`);
    }
  }
  const module: Module = { url: scriptKey(url), source, root, exports: new Map(), stars: [], top: { fn: root, names: new Map(), module: undefined as unknown as Module } };
  module.top.module = module;
  try {
    build(module);
  } catch (err) {
    if (err instanceof RangeError) throw new ScriptError("is nested too deeply");
    throw err;
  }
  return module;
}

/** Methods of `URLSearchParams` and of the address classes that applications bring. */
export const ADDS_PARAM = /^(set|append|(set|add)(Query|Url|Search)?(Argument|Arg|Param|Parameter|QueryParam))$/;

function build(module: Module) {
  const visit = (node: Node, parent: Node, outer: Scope) => {
    const below = children(node);
    node.parent = parent;
    node.module = module;
    let scope = outer;
    if (isFunction(node)) {
      if (node.type === "FunctionDeclaration" && node.id) declare(outer, node.id.name).defs.push(node);
      scope = { parent: outer, fn: node, names: new Map(), module };
      if (node.type === "FunctionExpression" && node.id) declare(scope, node.id.name).defs.push(node);
      node.params.forEach((p: Node, index: number) => declarePattern(p, (name, path, fallback) => void (declare(scope, name).param = { fn: node, index, path, ...(fallback ? { fallback } : {}) })));
    } else if (node.type === "BlockStatement" || node.type === "ForStatement" || node.type === "ForOfStatement" || node.type === "ForInStatement" || node.type === "SwitchStatement") {
      scope = { parent: outer, fn: outer.fn, names: new Map(), module };
    }
    node.scope = scope;
    if (node.type === "VariableDeclaration") {
      let home = scope;
      if (node.kind === "var") while (home.parent && home.parent.fn === home.fn) home = home.parent;
      for (const d of node.declarations) declarePattern(d.id, (name, path) => {
        const b = declare(home, name);
        if (d.init) b.defs.push(path.length ? { deferred: () => member(d.init, path, d.init) } : d.init);
      });
    } else if (isClass(node) && node.id) declare(node.type === "ClassDeclaration" ? outer : scope, node.id.name).defs.push(node);
    else if (node.type === "ImportDeclaration") {
      for (const s of node.specifiers) declare(scope, s.local.name).import = { module, from: node.source.value, name: s.type === "ImportDefaultSpecifier" ? "default" : s.type === "ImportNamespaceSpecifier" ? "*" : (s.imported.name ?? s.imported.value) };
    }
    for (const child of below) visit(child, node, scope);
  };
  visit(module.root, undefined, module.top);

  // The scopes are complete now, so a name can be looked up before its declaration is reached.
  const scopes = new Set<Scope>();
  for (const node of walk(module.root)) {
    scopes.add(node.scope);
    if (node.type === "AssignmentExpression") {
      const { left, right, operator } = node;
      if (left.type === "Identifier") {
        const b = lookup(left.scope, left.name);
        const more = operator === "+=" ? [right] : operator === "=" ? addedTo(left.name, right) : [];
        if (more.length) b?.appended.push(...more);
        else b?.defs.push(right);
      } else if (left.type === "MemberExpression" && left.object.type === "Identifier" && operator === "=") {
        const b = lookup(left.scope, left.object.name);
        const name = keyName(left);
        if (b && name !== undefined) b.props.set(name, [...(b.props.get(name) ?? []), right]);
      }
    }
    if (node.type === "CallExpression" && node.arguments.length === 2 && node.callee.type === "MemberExpression" && ADDS_PARAM.test(keyName(node.callee) ?? "")) {
      let { object } = node.callee;
      if (object.type === "MemberExpression" && keyName(object) === "searchParams") object = object.object;
      if (object.type === "Identifier") lookup(object.scope, object.name)?.params.push({ name: node.arguments[0], value: node.arguments[1] });
    }
    if (node.type === "ExportNamedDeclaration") {
      const from = node.source?.value;
      for (const s of node.specifiers) module.exports.set(s.exported.name ?? s.exported.value, from ? { from, name: s.local.name ?? s.local.value } : { node: s.local });
      const d = node.declaration;
      if (d?.id) module.exports.set(d.id.name, { node: d });
      for (const v of d?.declarations ?? []) declarePattern(v.id, (name) => module.exports.set(name, { node: { type: "Identifier", name, scope: v.scope, module, start: v.start, end: v.end, parent: v } }));
    } else if (node.type === "ExportDefaultDeclaration") module.exports.set("default", { node: node.declaration });
    else if (node.type === "ExportAllDeclaration") node.exported ? module.exports.set(node.exported.name, { from: node.source.value, name: "*" }) : module.stars.push(node.source.value);
  }
  for (const scope of scopes) for (const b of scope.names.values()) b.defs = b.defs.map((d) => (d.deferred ? d.deferred() : d));
}
