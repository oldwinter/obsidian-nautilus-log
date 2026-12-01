/**
 * Tiny dependency-free DOM double for the Wave 2B deck & planner tests. Supports only the
 * surface the production components touch: elements, attributes, class lists, dataset, inline
 * style, listeners, compound `.class[attr="value"]` lookups and scrollIntoView tracking.
 */

type Listener = (event: unknown) => void;

export interface FakeEventPayload {
  readonly [key: string]: unknown;
}

function walk(node: FakeElement, visit: (node: FakeElement) => void): void {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

function matchesCompound(node: FakeElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (trimmed === "" || /[\s>,+~]/.test(trimmed)) return false;
  const tokens = trimmed.match(/([.#]?[\w-]+|\[[^\]]+\])/g);
  if (!tokens || tokens.join("") !== trimmed) return false;
  for (const token of tokens) {
    if (token.startsWith(".")) {
      if (!node.classList.contains(token.slice(1))) return false;
    } else if (token.startsWith("#")) {
      if (node.getAttribute("id") !== token.slice(1)) return false;
    } else if (token.startsWith("[")) {
      const inner = token.slice(1, -1);
      const eq = inner.indexOf("=");
      if (eq === -1) {
        if (node.getAttribute(inner) === null) return false;
      } else {
        const name = inner.slice(0, eq);
        const rawValue = inner.slice(eq + 1);
        const value = rawValue.replace(/^["']|["']$/g, "");
        if (node.getAttribute(name) !== value) return false;
      }
    } else if (node.tagName !== token.toLowerCase()) {
      return false;
    }
  }
  return true;
}

export class FakeElement {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string | number> = {};
  readonly listeners = new Map<string, Set<Listener>>();
  className = "";
  textContent = "";
  hidden = false;
  title = "";
  type = "";
  value = "";
  placeholder = "";
  disabled = false;
  draggable = false;
  tabIndex = 0;
  isConnected = true;
  clientWidth = 900;
  parentElement: FakeElement | null = null;
  readonly scrollIntoViewCalls: Array<Record<string, unknown> | undefined> = [];
  readonly classList = {
    add: (...names: string[]): void => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const name of names) set.add(name);
      this.className = [...set].join(" ");
    },
    remove: (...names: string[]): void => {
      const remove = new Set(names);
      this.className = this.className.split(/\s+/).filter((name) => name && !remove.has(name)).join(" ");
    },
    toggle: (name: string, force?: boolean): boolean => {
      const has = this.classList.contains(name);
      const next = force ?? !has;
      if (next) this.classList.add(name);
      else this.classList.remove(name);
      return next;
    },
    contains: (name: string): boolean => this.className.split(/\s+/).includes(name),
  };

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toLowerCase();
    this.ownerDocument = ownerDocument;
  }

  get id(): string {
    return this.getAttribute("id") ?? "";
  }

  set id(value: string) {
    this.setAttribute("id", value);
  }

  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        const text = new FakeElement("#text", this.ownerDocument);
        text.textContent = node;
        text.parentElement = this;
        this.children.push(text);
        continue;
      }
      if (node.parentElement) {
        const index = node.parentElement.children.indexOf(node);
        if (index >= 0) node.parentElement.children.splice(index, 1);
      }
      node.parentElement = this;
      this.children.push(node);
    }
  }

  appendChild(node: FakeElement): FakeElement {
    this.append(node);
    return node;
  }

  prepend(...nodes: FakeElement[]): void {
    this.children.unshift(...nodes);
    for (const node of nodes) node.parentElement = this;
  }

  insertBefore(node: FakeElement, reference: FakeElement | null): FakeElement {
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index >= 0) this.children.splice(index, 0, node);
    else this.children.push(node);
    node.parentElement = this;
    return node;
  }

  replaceWith(next: FakeElement): void {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    const index = parent.children.indexOf(this);
    if (index >= 0) parent.children.splice(index, 1, next);
    next.parentElement = parent;
    this.parentElement = null;
  }

  remove(): void {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  setAttribute(name: string, value: string): void {
    if (name === "class") this.className = value;
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    if (name === "class") return this.className;
    if (name.startsWith("data-")) {
      const key = name
        .slice("data-".length)
        .replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      const value = this.dataset[key];
      if (value !== undefined) return value;
    }
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    if (name === "class") this.className = "";
    if (name.startsWith("data-")) {
      const key = name
        .slice("data-".length)
        .replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      delete this.dataset[key];
    }
    this.attributes.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  addEventListener(type: string, handler: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(handler);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, handler: Listener): void {
    this.listeners.get(type)?.delete(handler);
  }

  dispatch(type: string, event: FakeEventPayload = {}): void {
    const payload = {
      preventDefault(): void {},
      stopPropagation(): void {},
      ...event,
    };
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(payload);
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    return this.children.some((child) => child.contains(target));
  }

  findAll(predicate: (node: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    walk(this, (node) => {
      if (predicate(node)) out.push(node);
    });
    return out;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.findAll((node) => node !== this && matchesCompound(node, selector));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  scrollIntoView(options?: Record<string, unknown>): void {
    this.scrollIntoViewCalls.push(options);
  }

  focus(): void {}

  blur(): void {}

  getBoundingClientRect(): Record<string, number> {
    return { width: 900, height: 600, top: 0, left: 0, right: 900, bottom: 600 };
  }

  getClientRects(): readonly Record<string, number>[] {
    return [this.getBoundingClientRect()];
  }

  getContext(): null {
    return null;
  }

  get offsetWidth(): number {
    return 100;
  }
}

export class FakeDocument {
  hidden = false;
  visibilityState = "visible";
  activeElement: FakeElement | null = null;
  readonly defaultView = null;
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  readonly listeners = new Map<string, Set<Listener>>();

  constructor() {
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_namespace: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  getElementById(id: string): FakeElement | null {
    return this.documentElement.findAll((node) => node.getAttribute("id") === id)[0]
      ?? this.body.findAll((node) => node.getAttribute("id") === id)[0]
      ?? null;
  }

  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector) ?? this.body.querySelector(selector);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return [
      ...this.documentElement.querySelectorAll(selector),
      ...this.body.querySelectorAll(selector),
    ];
  }

  addEventListener(type: string, handler: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(handler);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, handler: Listener): void {
    this.listeners.get(type)?.delete(handler);
  }

  dispatch(type: string, event: FakeEventPayload = {}): void {
    const payload = { preventDefault(): void {}, stopPropagation(): void {}, ...event };
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(payload);
  }
}
