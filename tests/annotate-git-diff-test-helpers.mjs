export class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this.dataset = {};
    this.listeners = new Map();
    this.style = {};
    this.innerHTMLWrites = 0;
    this._innerHTML = "";
    this._matches = new Map();
  }

  set innerHTML(value) {
    this._innerHTML = value;
    this.innerHTMLWrites += 1;
    this.children = [];
    this._matches.clear();
  }

  get innerHTML() {
    return this._innerHTML;
  }

  append(...children) {
    this.children.push(...children);
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  // Markup is not parsed: each selector gets one stand-in until the markup is replaced.
  querySelector(selector) {
    if (!this._matches.has(selector)) this._matches.set(selector, new FakeElement());
    return this._matches.get(selector);
  }

  getBoundingClientRect() {
    return { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 };
  }

  remove() {}

  contains(element) {
    return this === element || [...this._matches.values()].includes(element);
  }

  focus() {
    this.focused = true;
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  removeEventListener(type, listener) {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }

  dispatch(type, event = {}) {
    this.listeners.get(type)?.(event);
  }
}

export function sidebarRows(fileTreeEl) {
  return fileTreeEl.children.flatMap((child) =>
    child.tagName === "button" ? [child] : sidebarRows(child),
  );
}
