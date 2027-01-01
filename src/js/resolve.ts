// Works out what an expression can be, across functions and modules, without running anything.
import { chooses } from "../dispatch.js";
import { children, isClass, isFunction, keyName, lookup, walk, type Binding, type Module, type Node } from "./ast.js";

/** Which arguments a function was called with, for each function on the way to an expression. */
export type Env = ReadonlyMap<Node, { args: Node[]; env?: Env }>;

export interface Ref {
  node: Node;
  env: Env;
  /** The value is a parameter of this function, and its callers are not looked at. */
  param?: Node;
}

/** Text with gaps. A gap that comes from a parameter knows whose. */
export type Part = string | { name: string; param?: Node };
export type Text = Part[];

const NONE: Env = new Map();
const MAX_DEPTH = 24;
const MAX_TEXTS = 8;
/** A `switch` can choose between many operations. */
const MAX_CHOSEN = 40;
const last = <T>(list: T[]) => list[list.length - 1];

export class OutOfTime extends Error {}

export interface CallSite {
  call: Node;
  env: Env;
}

/** Names too common to say which function a call means. */
const COMMON = new Set("get set add has delete map filter forEach find push pop then catch finally call apply bind on off emit send open close create update remove load save init render toString valueOf next return throw start stop run exec test match replace split join slice concat reduce some every keys values entries includes indexOf sort data name type value json text request fetch post put patch head options".split(" "));

export class Resolver {
  private readonly modules = new Map<string, Module>();
  /** webpack modules by id. Several builds on one page can use the same id. */
  private readonly packed = new Map<string, Node[]>();
  private readonly packedFunctions = new Set<Node>();
  private readonly sites = new Map<Node, CallSite[]>();
  /** Methods by name, for calls on an object that could not be followed. */
  private readonly methods = new Map<string, Node[]>();
  /** Methods by class and name, such as "overlay.load", for calls on a variable that is named after its class. */
  private readonly classMethods = new Map<string, Node[]>();
  /** Classes that a build turned into functions: `createClass(API, [{ key: "request", value: function }])`. */
  private readonly oldClasses = new Map<Node, Map<string, Node>>();
  private readonly oldMembers = new Map<Node, Node>();
  private readonly active = new Set<Binding>();
  private steps = 0;
  /** Steps left for the current question. Without it one tangled expression could take all the time there is. */
  private fuel = 0;

  constructor(
    list: Module[],
    private readonly deadline: number,
  ) {
    for (const m of list) this.modules.set(m.url, m);
    const calls: Node[] = [];
    for (const m of list) for (const node of walk(m.root)) {
      if (node.type === "CallExpression" || node.type === "NewExpression") calls.push(node);
      if (node.type === "CallExpression") {
        this.findOldClass(node);
        this.findEnum(node);
      }
      if (node.type === "ObjectExpression" || node.type === "ArrayExpression") this.findPacked(node);
      // `Overlay.prototype.load = function () {}`
      if (node.type === "AssignmentExpression" && isFunction(node.right) && node.left.type === "MemberExpression" && node.left.object.type === "MemberExpression" && keyName(node.left.object) === "prototype") this.addMethod(node.left.object.object.name, keyName(node.left), node.right);
      if (node.type === "MethodDefinition" && isFunction(node.value)) this.addMethod((node.parent?.parent?.id ?? node.parent?.parent?.parent?.id)?.name, keyName(node), node.value);
      if (node.type === "Property" || node.type === "MethodDefinition" || node.type === "PropertyDefinition") {
        const name = keyName(node);
        if (name && isFunction(node.value)) this.methods.set(name, [...(this.methods.get(name) ?? []), node.value]);
      }
    }
    for (const call of calls) {
      this.refuel(3000);
      for (const { node, env } of this.callee(call)) {
        const list = this.sites.get(node) ?? [];
        if (!list.length) this.sites.set(node, list);
        list.push({ call, env });
      }
    }
    for (const call of calls) this.findKeyed(call);
  }

  tick() {
    if (++this.steps % 512 === 0 && Date.now() > this.deadline) throw new OutOfTime();
  }

  refuel(steps = 20_000) {
    this.fuel = steps;
  }

  callsTo(fn: Node): CallSite[] {
    return this.sites.get(fn) ?? [];
  }

  /** `{ 123: (module, exports, require) => ... }`, as webpack writes its modules. */
  private findPacked(node: Node) {
    const entries: Array<[string, Node]> = node.type === "ArrayExpression" ? node.elements.map((e: Node, i: number) => [String(i), e]) : node.properties.map((p: Node) => [p.type === "Property" ? (keyName(p) ?? "") : "", p.value]);
    const functions = entries.filter(([id, f]) => id && isFunction(f) && f.params.length <= 3 && f.params.every((p: Node) => p.type === "Identifier"));
    if (!functions.length || functions.length !== entries.filter(([, f]) => f).length) return;
    // Told from an ordinary object of functions by its ids, or by where it stands.
    const numbered = functions.every(([id]) => /^\d+$/.test(id) || /[./]/.test(id));
    if (!numbered) return;
    for (const [id, f] of functions) {
      this.packed.set(id, [...(this.packed.get(id) ?? []), f]);
      this.packedFunctions.add(f);
    }
  }

  private findOldClass(call: Node) {
    const [target, members] = call.arguments;
    if (target?.type !== "Identifier" || members?.type !== "ArrayExpression") return;
    const cls = lookup(target.scope, target.name)?.defs.find(isFunction);
    if (!cls) return;
    for (const m of members.elements) {
      const get = (name: string) => m?.properties?.find((p: Node) => p.type === "Property" && keyName(p) === name)?.value;
      const key = get("key")?.value;
      const value = get("value");
      if (typeof key !== "string" || !isFunction(value)) return;
      const own = this.oldClasses.get(cls) ?? new Map<string, Node>();
      this.oldClasses.set(cls, own.set(key, value));
      this.oldMembers.set(m, cls);
    }
  }

  private addMethod(owner: string | undefined, name: string | undefined, fn: Node) {
    if (!owner || !name) return;
    const key = `${owner.toLowerCase()}.${name}`;
    this.classMethods.set(key, [...(this.classMethods.get(key) ?? []), fn]);
  }

  /** The functions that a call runs. */
  private callee(call: Node): Ref[] {
    const refs = this.follow(call.callee, NONE).flatMap((r) => (isClass(r.node) ? this.constructorOf(r) : [r])).filter((r) => isFunction(r.node));
    if (refs.length) return refs;
    let c = call.callee;
    while (c.type === "SequenceExpression" || c.type === "ChainExpression") c = c.type === "ChainExpression" ? c.expression : last(c.expressions);
    if (c.type !== "MemberExpression") return [];
    const name = keyName(c);
    const object = (c.object.type === "Identifier" ? c.object.name : keyName(c.object))?.replace(/^[_#$]+/, "").toLowerCase();
    // Some applications begin the names of their classes with a C.
    for (const owner of name && object?.length > 3 ? [object, `c${object}`] : []) {
      const own = this.classMethods.get(`${owner}.${name}`) ?? [];
      if (own.length === 1) return [{ node: own[0], env: NONE }];
    }
    if (!name || name.length < 3 || COMMON.has(name)) return [];
    const same = this.methods.get(name) ?? [];
    return same.length === 1 ? [{ node: same[0], env: NONE }] : [];
  }

  /** `(function (e) { e.A = "x" })(X || (X = {}))`, as TypeScript writes an enum. `follow` handles the form that returns `e`. */
  private findEnum(call: Node) {
    const [arg] = call.arguments;
    if (arg?.type !== "LogicalExpression" || arg.left.type !== "Identifier" || !this.enumMembers(call)) return;
    lookup(arg.left.scope, arg.left.name)?.defs.unshift(call);
  }

  private enumMembers(call: Node): Map<string, Node[]> | undefined {
    const { callee, arguments: args } = call;
    if (!isFunction(callee) || args.length !== 1 || callee.params[0]?.type !== "Identifier") return undefined;
    if (args[0].type !== "LogicalExpression" && !(args[0].type === "ObjectExpression" && !args[0].properties.length)) return undefined;
    const props = lookup(callee.params[0].scope, callee.params[0].name)?.props;
    return props?.size ? props : undefined;
  }

  /** `useSWR(address, (address) => get(address))`: the library calls the function with the key that stands before it. */
  private findKeyed(call: Node) {
    const [key, given] = call.arguments;
    if (!key || !given || !/^(ArrowFunctionExpression|FunctionExpression|Identifier)$/.test(given.type)) return;
    if (isFunction(key) || key.type === "ObjectExpression" || (key.type === "Literal" && !String(key.value).includes("/"))) return;
    this.refuel(500);
    for (const { node } of this.follow(given, NONE)) {
      if (!isFunction(node) || !node.params.length || this.sites.has(node)) continue;
      this.sites.set(node, [{ call: { ...call, arguments: [key] }, env: NONE }]);
    }
  }

  private constructorOf(r: Ref): Ref[] {
    if (!isClass(r.node)) return [{ node: r.node, env: r.env }];
    const c = r.node.body.body.find((m: Node) => m.type === "MethodDefinition" && m.kind === "constructor");
    return c ? [{ node: c.value, env: r.env }] : [];
  }

  /** Follows names, members and simple calls to the nodes that define a value. */
  follow(node: Node, env: Env, depth = 0): Ref[] {
    this.tick();
    if (!node) return [];
    const here = [{ node, env }];
    if (depth > MAX_DEPTH || --this.fuel < 0) return here;
    const go = (n: Node, e: Env = env) => this.follow(n, e, depth + 1);
    switch (node.type) {
      case "Identifier": {
        const b = lookup(node.scope, node.name);
        if (!b) return here;
        if (b.import) return this.exported(this.find(b.import.module, b.import.from), b.import.name, depth);
        if (b.param) {
          const { fn, index, path, fallback } = b.param;
          const given = env.get(fn);
          if (!given) return b.defs.length === 1 ? go(b.defs[0]) : this.requireParam(b.param) ?? [{ node, env, param: fn }];
          const arg = given.args[index];
          let refs = arg ? go(arg, given.env ?? env) : [];
          for (const name of path) refs = refs.flatMap((r) => (r.param ? [r] : this.member(r, name, depth + 1)));
          return refs.length ? refs : fallback ? go(fallback) : [];
        }
        return b.defs.length ? b.defs.slice(0, 4).flatMap((d) => go(d)) : here;
      }
      case "MemberExpression": {
        const name = keyName(node) ?? this.fixed(node.property, env, depth);
        if (name === undefined) return here;
        if (node.object.type === "Identifier") {
          if (node.object.name === "arguments" && /^\d+$/.test(name)) {
            let fn = node.scope.fn;
            while (fn.type === "ArrowFunctionExpression") fn = fn.parent.scope.fn;
            const given = env.get(fn);
            if (!given) return [{ node, env, param: fn }];
            return given.args[Number(name)] ? go(given.args[Number(name)], given.env ?? env) : [];
          }
          const assigned = lookup(node.scope, node.object.name)?.props.get(name);
          if (assigned) return assigned.slice(0, 4).flatMap((a) => go(a));
        }
        const objects = go(node.object);
        const found = objects.flatMap((o) => (o.param ? [] : this.member(o, name, depth + 1)));
        if (found.length) return found;
        const param = objects.find((o) => o.param)?.param;
        return [{ node, env, ...(param ? { param } : {}) }];
      }
      case "ThisExpression": {
        for (let n = node.parent; n; n = n.parent) {
          if (isClass(n)) return [{ node: n, env }];
          // `Overlay.prototype.load = function () { this.x() }`
          const to = n.type === "FunctionExpression" && n.parent?.type === "AssignmentExpression" ? n.parent.left : undefined;
          if (to?.type === "MemberExpression" && to.object.type === "MemberExpression" && keyName(to.object) === "prototype") return [{ node: { type: "Prototype", name: to.object.object.name, scope: node.scope, module: node.module, start: node.start, end: node.end }, env }];
          if (n.type === "FunctionExpression" && n.parent?.type === "Property" && n.parent.parent?.type === "ObjectExpression") return [{ node: this.oldMembers.get(n.parent.parent) ?? n.parent.parent, env }];
        }
        return here;
      }
      case "SequenceExpression":
        return go(last(node.expressions));
      case "ChainExpression":
        return go(node.expression);
      case "AwaitExpression":
        return go(node.argument);
      case "AssignmentExpression":
        return go(node.right);
      case "LogicalExpression":
        return node.operator === "&&" ? go(node.right) : [...go(node.left), ...go(node.right)];
      case "ConditionalExpression":
        return [...go(node.consequent), ...go(node.alternate)];
      case "NewExpression": {
        const classes = go(node.callee).filter((r) => isClass(r.node) || this.oldClasses.has(r.node));
        if (!classes.length) return here;
        return classes.flatMap((c): Ref[] => {
          const [k] = this.constructorOf(c);
          return [k ? { node: c.node, env: new Map([...env, ...c.env, [k.node, { args: node.arguments, env }]]) } : c];
        });
      }
      case "CallExpression": {
        if (this.enumMembers(node)) return here;
        const packed = this.required(node);
        if (packed) return packed;
        if (this.isObjectHelper(node, "freeze") || this.isObjectHelper(node, "seal")) return go(node.arguments[0]);
        const functions = go(node.callee).filter((r) => isFunction(r.node));
        const results = functions.flatMap((f) => (env.has(f.node) && depth > 4 ? [] : this.returned(f.node).flatMap((r) => this.follow(r, new Map([...env, ...f.env, [f.node, { args: node.arguments, env }]]), depth + 2))));
        return results.length ? results.slice(0, 6) : here;
      }
      default:
        return here;
    }
  }

  isObjectHelper(node: Node, name: string) {
    return node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.name === "Object" && keyName(node.callee) === name;
  }

  /** What a function returns, when it says so plainly. */
  private returned(fn: Node): Node[] {
    if (fn.returns) return fn.returns;
    if (fn.body.type !== "BlockStatement") return (fn.returns = [fn.body]);
    const found: Node[] = [];
    const look = (n: Node) => {
      if (n.type === "ReturnStatement" && n.argument) found.push(n.argument);
      else if (!isFunction(n) && !isClass(n)) for (const c of children(n)) look(c);
    };
    look(fn.body);
    Object.defineProperty(fn, "returns", { value: found.slice(0, 4), enumerable: false });
    return fn.returns;
  }

  /** A member of a value that `follow` has reached. */
  member(ref: Ref, name: string, depth = 0): Ref[] {
    this.tick();
    if (depth > MAX_DEPTH || name === "...") return [];
    const { node, env } = ref;
    const go = (n: Node) => this.follow(n, env, depth + 1);
    if (node.type === "ObjectExpression") {
      for (const p of [...node.properties].reverse()) {
        if (p.type === "SpreadElement") {
          const found = this.follow(p.argument, env, depth + 1).flatMap((r) => (r.param ? [] : this.member(r, name, depth + 1)));
          if (found.length) return found;
        } else if ((keyName(p) ?? this.fixed(p.key, env, depth)) === name) return p.kind === "get" ? this.returned(p.value).flatMap(go) : go(p.value);
      }
      return [];
    }
    if (this.isObjectHelper(node, "assign")) return [...node.arguments].reverse().map((a: Node) => this.follow(a, env, depth + 1).flatMap((r) => (r.param ? [] : this.member(r, name, depth + 1)))).find((r) => r.length) ?? [];
    if (node.type === "ArrayExpression") return node.elements[Number(name)] ? go(node.elements[Number(name)]) : [];
    if (isClass(node)) {
      for (const m of node.body.body) if (keyName(m) === name && m.value) return m.kind === "get" ? this.returned(m.value).flatMap(go) : m.type === "MethodDefinition" ? [{ node: m.value, env }] : go(m.value);
      const own = this.assignedToThis(node).get(name);
      if (own) return own.flatMap(go);
      return node.superClass ? this.follow(node.superClass, env, depth + 1).flatMap((r) => (isClass(r.node) ? this.member(r, name, depth + 1) : [])) : [];
    }
    const old = this.oldClasses.get(node);
    if (old) return old.has(name) ? [{ node: old.get(name), env }] : (this.assignedToThis(node).get(name) ?? []).flatMap(go);
    if (node.type === "CallExpression") return (this.enumMembers(node)?.get(name) ?? []).flatMap(go);
    if (node.type === "Prototype") return (this.classMethods.get(`${String(node.name).toLowerCase()}.${name}`) ?? []).map((n) => ({ node: n, env }));
    if (node.type === "Program") return this.exported(node.module, name, depth);
    if (this.packedFunctions.has(node)) return this.packedExport(node, name, depth);
    return [];
  }

  /** `this.base = ...` anywhere in a class. */
  private assignedToThis(cls: Node): Map<string, Node[]> {
    if (cls.own) return cls.own;
    const own = new Map<string, Node[]>();
    const look = (n: Node) => {
      if (n.type === "AssignmentExpression" && n.left.type === "MemberExpression" && n.left.object.type === "ThisExpression") {
        const name = keyName(n.left);
        if (name) own.set(name, [...(own.get(name) ?? []), n.right].slice(0, 4));
      }
      for (const c of children(n)) if (!isClass(c)) look(c);
    };
    look(cls.body);
    Object.defineProperty(cls, "own", { value: own, enumerable: false });
    return own;
  }

  // ---- Modules ----

  private find(from: Module, specifier: string): Module | undefined {
    try {
      return this.modules.get(new URL(specifier, from.url).href.split(/[?#]/)[0]!);
    } catch {
      return undefined;
    }
  }

  private exported(module: Module | undefined, name: string, depth: number): Ref[] {
    if (!module || depth > MAX_DEPTH) return [];
    if (name === "*") return [{ node: module.root, env: NONE }];
    const e = module.exports.get(name);
    if (e?.node) return this.follow(e.node, NONE, depth + 1);
    if (e?.from) return this.exported(this.find(module, e.from), e.name!, depth + 1);
    return module.stars.flatMap((s) => this.exported(this.find(module, s), name, depth + 1));
  }

  /** The third parameter of a webpack module is its require function. */
  private requireParam(param: { fn: Node; index: number }): Ref[] | undefined {
    return param.index === 2 && this.packedFunctions.has(param.fn) ? [] : undefined;
  }

  private isRequire(node: Node): boolean {
    if (node?.type !== "Identifier") return false;
    const b = lookup(node.scope, node.name);
    return Boolean(b?.param && b.param.index === 2 && this.packedFunctions.has(b.param.fn));
  }

  /** `n(123)`, and `n.n(x)`, which wraps a module for default imports. */
  private required(call: Node): Ref[] | undefined {
    const { callee, arguments: args } = call;
    if (this.isRequire(callee) && args[0]?.type === "Literal") return (this.packed.get(String(args[0].value)) ?? []).slice(0, 2).map((node) => ({ node, env: NONE }));
    if (callee.type === "MemberExpression" && this.isRequire(callee.object) && keyName(callee) === "n") return this.follow(args[0], NONE, 1);
    if (callee.type === "Identifier" && !args.length) {
      const refs = lookup(callee.scope, callee.name)?.defs[0];
      if (refs?.type === "CallExpression" && refs.callee.type === "MemberExpression" && this.isRequire(refs.callee.object) && keyName(refs.callee) === "n") return this.follow(refs, NONE, 1).flatMap((r) => (this.packedFunctions.has(r.node) ? this.packedExport(r.node, "default", 2) : [r]));
    }
    return undefined;
  }

  private packedExport(fn: Node, name: string, depth: number): Ref[] {
    if (!fn.packedExports) {
      const found = new Map<string, Node>();
      const own = (n: Node, index: number) => n?.type === "Identifier" && lookup(n.scope, n.name)?.param?.fn === fn && lookup(n.scope, n.name)?.param?.index === index;
      const look = (n: Node) => {
        // n.d(exports, { name: () => value })
        if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && keyName(n.callee) === "d" && own(n.arguments[0], 1)) {
          const [, table, getter] = n.arguments;
          if (table?.type === "ObjectExpression") for (const p of table.properties) if (isFunction(p.value)) found.set(keyName(p) ?? "", this.returned(p.value)[0]);
          if (table?.type === "Literal" && isFunction(getter)) found.set(String(table.value), this.returned(getter)[0]);
        }
        if (n.type === "AssignmentExpression" && n.left.type === "MemberExpression") {
          if (own(n.left.object, 1)) found.set(keyName(n.left) ?? "", n.right);
          else if (own(n.left.object, 0) && keyName(n.left) === "exports") found.set("*", n.right);
          else if (n.left.object.type === "MemberExpression" && own(n.left.object.object, 0) && keyName(n.left.object) === "exports") found.set(keyName(n.left) ?? "", n.right);
        }
        for (const c of children(n)) look(c);
      };
      look(fn.body);
      Object.defineProperty(fn, "packedExports", { value: found, enumerable: false });
    }
    const direct = fn.packedExports.get(name);
    if (direct) return this.follow(direct, NONE, depth + 1);
    const whole = fn.packedExports.get("*");
    if (!whole) return [];
    const refs = this.follow(whole, NONE, depth + 1);
    return name === "default" || name === "a" ? refs : refs.flatMap((r) => this.member(r, name, depth + 1));
  }

  // ---- Text ----

  private fixed(node: Node, env: Env, depth: number): string | undefined {
    if (depth > 6 || !node || node.type === "PrivateIdentifier") return undefined;
    const [only, more] = this.texts(node, env, depth + 8);
    return only && !more && only.every((p) => typeof p === "string") ? only.join("") : undefined;
  }

  /** The texts an expression can be. A part that is not known is a gap with a name. */
  texts(node: Node, env: Env, depth = 0): Text[] {
    this.tick();
    if (!node) return [];
    const gap = (n: Node, param?: Node): Text[] => [[{ name: nameOf(n), ...(param ? { param } : {}) }]];
    if (depth > MAX_DEPTH || --this.fuel < 0) return gap(node);
    const go = (n: Node, e: Env = env) => this.texts(n, e, depth + 1);
    const join = (lists: Text[][]): Text[] => lists.reduce<Text[]>((all, next) => all.flatMap((a) => next.map((n) => [...a, ...n])).slice(0, MAX_TEXTS), [[]]);
    switch (node.type) {
      case "Literal":
        return node.value === null || typeof node.value === "object" ? gap(node) : [[String(node.value)]];
      case "TemplateLiteral":
        return join(node.quasis.flatMap((q: Node, i: number) => [[[q.value.cooked ?? ""]], ...(node.expressions[i] ? [go(node.expressions[i])] : [])]));
      case "TaggedTemplateExpression":
        return go(node.quasi);
      case "BinaryExpression":
        return node.operator === "+" ? join([go(node.left), go(node.right)]) : gap(node);
      case "ArrayExpression":
        return gap(node);
      case "NewExpression":
        if (node.callee.name === "URL") return node.arguments[1] ? resolveUrls(go(node.arguments[0]), go(node.arguments[1])) : go(node.arguments[0]);
        if (node.callee.name === "Request") return go(node.arguments[0]);
        if (node.callee.name === "URLSearchParams") return this.queryOf(node.arguments[0], env, depth);
        if (isAddress(node) && node.arguments[0]) return go(node.arguments[0]);
        break;
      case "CallExpression": {
        const { callee, arguments: args } = node;
        const name = callee.type === "MemberExpression" ? keyName(callee) : callee.name;
        if (callee.type === "Identifier" && /^(encodeURIComponent|encodeURI|decodeURIComponent|decodeURI|String)$/.test(name)) {
          // `encodeURIComponent(name ?? "")` is still a place for a value.
          const values = go(args[0]).filter((t) => textOfParts(t));
          return values.length ? values : gap(args[0]);
        }
        if (callee.type === "MemberExpression") {
          if (name === "concat") return join([go(callee.object), ...args.map((a: Node) => go(a))]);
          if (/^(toString|trim|toLocaleLowerCase|valueOf|href)$/.test(name) || (/^get(Url|URL|Href)$/.test(name) && !args.length && this.isAddressOf(callee.object) && !this.hasOwn(callee, env, depth))) return go(callee.object);
          if (name === "toUpperCase" || name === "toLowerCase") return go(callee.object).map((t) => t.map((p) => (typeof p === "string" ? (name === "toUpperCase" ? p.toUpperCase() : p.toLowerCase()) : p)));
          if (name === "replace" && args[0]?.type === "Literal" && typeof args[0].value === "string") return join([go(callee.object).map((t) => t.flatMap((p) => (typeof p === "string" && p.includes(args[0].value) ? [p.slice(0, p.indexOf(args[0].value)), { name: args[0].value.replace(/\W/g, "") || "value" }, p.slice(p.indexOf(args[0].value) + args[0].value.length)] : [p])))]);
          if (name === "replace") return go(callee.object);
          if (name === "join" && args.length <= 1) {
            const [array] = this.follow(callee.object, env, depth + 1);
            const by = args[0] ? this.fixed(args[0], env, depth) : ",";
            if (array?.node.type === "ArrayExpression" && by !== undefined) return join(array.node.elements.filter(Boolean).flatMap((e: Node, i: number) => [...(i ? [[[by]]] : []), this.texts(e.type === "SpreadElement" ? e.argument : e, array.env, depth + 1)]));
          }
        }
        // `$.param({ ... })`, `qs.stringify({ ... })`, and helpers of the application that are named for it.
        if (args.length === 1 && (QUERY_HELPER.test(name ?? "") || (name === "stringify" && (callee.type === "Identifier" || /^(qs|querystring)$/i.test(callee.object?.name ?? ""))) || (name === "param" && /^(\$|jQuery)$/.test(callee.object?.name ?? "")))) return this.queryOf(args[0], env, depth);
        break;
      }
      case "MemberExpression":
        if (keyName(node) === "href" && this.isAddressOf(node.object) && !this.hasOwn(node, env, depth)) return go(node.object);
        // The page's own origin.
        if (/^(origin|protocol|host|hostname|port|pathname|href)$/.test(keyName(node) ?? "") && /(^|\.)location$/.test(nameOfPath(node.object))) return [[""]];
        break;
    }
    // `path = root + "/" + path` would otherwise repeat itself.
    const binding = node.type === "Identifier" ? lookup(node.scope, node.name) : undefined;
    if (binding?.param && !binding.param.path.length) {
      // The caller's object, with what was added to it there and here.
      const given = env.get(binding.param.fn);
      const arg = given?.args[binding.param.index];
      if (arg?.type === "Identifier" && lookup(arg.scope, arg.name)?.defs.some(isAddress)) return this.withParams(this.texts(arg, given!.env ?? env, depth + 1), binding.params, env, depth);
    }
    if (binding && !binding.param) {
      if (this.active.has(binding)) return gap(node);
      this.active.add(binding);
      try {
        // An object for an address keeps what its methods add to it.
        const made = binding.defs.filter(isAddress);
        if (made.length) return this.withParams(made.slice(0, 4).flatMap((d) => go(d)), binding.params, env, depth);
        return this.textsOf(node, env, depth, gap);
      } finally {
        this.active.delete(binding);
      }
    }
    return this.textsOf(node, env, depth, gap);
  }

  /** The addresses that an object for one can stand for, with what was added to it, or that a helper makes of an object. */
  built(node: Node): Text[] {
    return this.isAddressOf(node) || node.type === "CallExpression" ? this.texts(node, NONE) : [];
  }

  private isAddressOf(node: Node): boolean {
    if (isAddress(node)) return true;
    const binding = node.type === "Identifier" ? lookup(node.scope, node.name) : undefined;
    // A function that is given one. Who calls it says which.
    return Boolean(binding && (binding.param || binding.defs.some(isAddress)));
  }

  /** Whether what a function was given has such a member itself, as in `open({ href: "/x" })`. Then it is no address object. */
  private hasOwn(member: Node, env: Env, depth: number): boolean {
    return this.follow(member, env, depth + 1).some((r) => r.node !== member);
  }

  /** The parameters of an object as `a=1&b={b}`. */
  private queryOf(node: Node, env: Env, depth: number): Text[] {
    if (!node) return [[""]];
    const pairs: Binding["params"] = [];
    let at = env;
    for (const r of this.follow(node, env, depth + 1)) {
      if (r.param) return [[{ name: nameOf(r.node), param: r.param }]];
      if (r.node.type === "Literal" || r.node.type === "TemplateLiteral") return this.texts(r.node, r.env, depth + 1);
      if (r.node.type !== "ObjectExpression") continue;
      at = r.env;
      for (const p of r.node.properties) if (p.type === "Property" && !p.computed) pairs.push({ name: { type: "Literal", value: keyName(p) }, value: p.value });
    }
    const own = node.type === "Identifier" ? lookup(node.scope, node.name) : undefined;
    for (const [name, values] of own?.props ?? []) for (const value of values) pairs.push({ name: { type: "Literal", value: name }, value });
    return pairs.length ? this.withParams([[]], pairs, at, depth).slice(0, MAX_CHOSEN) : [[{ name: "" }]];
  }

  /** Adds parameters to addresses. One that chooses an operation gives an address for each of its values. */
  private withParams(addresses: Text[], params: Binding["params"], env: Env, depth: number): Text[] {
    const isQuery = addresses.length === 1 && !addresses[0]!.length;
    const all = new Map<string, Text[]>();
    for (const { name, value } of params) {
      const key = this.fixed(name, env, depth);
      if (key) all.set(key, [...(all.get(key) ?? []), ...this.texts(value, env, depth + 1)]);
    }
    let out = addresses;
    for (const [key, values] of all) {
      const known = [...new Map(values.filter((v) => v.every((p) => typeof p === "string")).map((v) => [v.join(""), v])).values()];
      const some = chooses(key) ? [...known, ...values.filter((v) => v.some((p) => typeof p !== "string" && p.param)).slice(0, 1)] : [];
      const each: Text[] = some.length ? some : [[{ name: key.replace(/\W/g, "") }]];
      out = out.flatMap((a) => each.map((v): Text => [...a, a.length ? (isQuery || a.some((p) => typeof p === "string" && p.includes("?")) ? "&" : "?") : "", `${key}=`, ...v])).slice(0, MAX_CHOSEN);
    }
    return out;
  }

  private textsOf(node: Node, env: Env, depth: number, gap: (n: Node, param?: Node) => Text[]): Text[] {
    const refs = this.follow(node, env, depth + 1);
    const texts = refs.flatMap((r) => (r.param ? gap(node, r.param) : r.node === node ? gap(node) : isFunction(r.node) || isClass(r.node) ? gap(node) : this.texts(r.node, r.env, depth + 1)));
    // A known text says more than a gap beside it: `options.base || "/api"`.
    const known = texts.filter((t) => t.some((p) => typeof p === "string" && p) || t.every((p) => typeof p === "string"));
    return (known.length ? known : texts.length ? texts : gap(node)).slice(0, MAX_TEXTS);
  }

  /** `"js/" + e + "." + { 1: "ab", 2: "cd" }[e] + ".js"`: one text for each key, as webpack names its chunks. */
  fileNames(node: Node): string[] {
    const keys = new Set<string>();
    let param: Node;
    const look = (n: Node) => {
      if (n.type === "MemberExpression" && n.computed && n.object.type === "ObjectExpression" && n.property.type === "Identifier") {
        param = n.property;
        for (const p of n.object.properties) if (p.type === "Property") keys.add(keyName(p) ?? "");
      }
      for (const c of children(n)) look(c);
    };
    look(node);
    const b = param && lookup(param.scope, param.name)?.param;
    if (!b) return [];
    return [...keys].slice(0, 2000).flatMap((k) => {
      const args: Node[] = [];
      args[b.index] = { type: "Literal", value: k };
      return this.texts(node, new Map([[b.fn, { args }]])).filter((t) => t.every((p) => typeof p === "string")).map((t) => t.join(""));
    });
  }
}

/** `new URL(x)`, and the address classes that applications bring. */
const isAddress = (node: Node): boolean => node?.type === "NewExpression" && /(^|[a-z_])(url|uri)$/i.test(node.callee.name ?? keyName(node.callee) ?? "") && node.callee.name !== "URLSearchParams";
const QUERY_HELPER = /(to|build|make|encode|create|format)_?(url_?)?(search_?params|query(_?string)?|params)$|^(url_?encode_?data|serialize(_?params)?)$/i;

const textOfParts = (t: Text) => t.some((p) => typeof p !== "string" || p);

function resolveUrls(paths: Text[], bases: Text[]): Text[] {
  return paths.flatMap((p) => (typeof p[0] === "string" && /^(https?:|\/)/.test(p[0]) ? [p] : bases.map((b) => [...b, ...p]))).slice(0, MAX_TEXTS);
}

function nameOfPath(node: Node): string {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression") return `${nameOfPath(node.object)}.${keyName(node) ?? "?"}`;
  return "?";
}

/** A name for a gap: `order.id` gives `id`, and a minified name gives nothing. */
export function nameOf(node: Node): string {
  if (node?.type === "MemberExpression") {
    const own = keyName(node);
    return own && own.length > 1 && !/^\d+$/.test(own) ? own : nameOf(node.object);
  }
  if (node?.type === "Identifier") return node.name.length > 2 ? node.name : "";
  if (node?.type === "CallExpression") return node.arguments[0] && /^(encodeURIComponent|String|encodeURI)$/.test(node.callee.name ?? "") ? nameOf(node.arguments[0]) : "";
  if (node?.type === "ChainExpression") return nameOf(node.expression);
  return "";
}
