export type Listener = (event?: unknown) => void;

export class FakeElement {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  attributes = new Map<string, string>();
  style: Record<string, string | number | undefined> = {};
  textContent = "";
  disabled = false;
  private listeners = new Map<string, Listener[]>();

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toLowerCase();
    this.ownerDocument = doc;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0;
  }

  dispatch(type: string, event: unknown = { type, target: this, preventDefault() {} }): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  click(): void {
    if (this.disabled) return;
    this.dispatch("click");
  }

  focus(): void {
    this.dispatch("focus");
  }

  blur(): void {
    this.dispatch("blur");
  }

  walk(): FakeElement[] {
    return [this, ...this.children.flatMap((child) => child.walk())];
  }

  findByTag(tag: string): FakeElement[] {
    return this.walk().filter((el) => el.tagName === tag.toLowerCase());
  }
}

export class FakeDocument {
  readonly baseURI: string;
  readonly body: FakeElement;

  constructor(baseURI = "https://humanchat.fyi/door") {
    this.baseURI = baseURI;
    this.body = new FakeElement("body", this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  querySelector(selector: string): FakeElement | null {
    if (selector.startsWith("#")) {
      const id = selector.slice(1);
      return this.body.walk().find((el) => el.getAttribute("id") === id) ?? null;
    }
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return this.body.walk().find((el) => (el.getAttribute("class") ?? "").split(/\s+/).includes(cls)) ?? null;
    }
    return this.body.walk().find((el) => el.tagName === selector.toLowerCase()) ?? null;
  }
}
