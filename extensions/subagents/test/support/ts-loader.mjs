// ESM loader hook: rewrite .js imports to .ts when the .js file doesn't exist
// but a .ts file does. This bridges the gap between source-level .js extension
// imports and the actual .ts files on disk.

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const renderPiCodingAgentShim = `
export function getMarkdownTheme() { return {}; }
export function keyText(keybinding) { return keybinding === "app.tools.expand" ? "configured-expand-key" : ""; }
`;

const realPiTuiUrl = pathToFileURL(
  createRequire(import.meta.url).resolve("@earendil-works/pi-tui"),
).href;

const renderPiTuiShim = `
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from ${JSON.stringify(realPiTuiUrl)};
export { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi };

function wrapText(text, width) {
  return wrapTextWithAnsi(String(text), Math.max(1, width || 1));
}

export class Text {
  constructor(text) {
    this.text = text;
  }

  invalidate() {}

  render(width) {
    return wrapText(this.text, width);
  }
}

export class Spacer {
  constructor(lines = 1) {
    this.lines = lines;
  }

  invalidate() {}

  render() {
    return Array.from({ length: this.lines }, () => "");
  }
}

export class Markdown {
  constructor(text) {
    this.text = text;
  }

  invalidate() {}

  render(width) {
    return wrapText(this.text, width);
  }
}

export class Container {
  constructor() {
    this.children = [];
  }

  invalidate() {}

  addChild(child) {
    this.children.push(child);
  }

  render(width) {
    return this.children.flatMap((child) => child.render(width));
  }
}
`;

function asDataModule(source) {
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

export function resolve(specifier, context, nextResolve) {
  const isRenderSource = /\/render(?:-(?:result|primitives|widget))?\.ts$/.test(
    context.parentURL ?? "",
  );
  if (isRenderSource) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: asDataModule(renderPiCodingAgentShim), shortCircuit: true };
    }
    if (specifier === "@earendil-works/pi-tui") {
      return { url: asDataModule(renderPiTuiShim), shortCircuit: true };
    }
  }

  if (!specifier.startsWith(".") || !specifier.endsWith(".js")) {
    return nextResolve(specifier, context);
  }

  const parentDir = context.parentURL
    ? path.dirname(fileURLToPath(context.parentURL))
    : process.cwd();
  const jsPath = path.resolve(parentDir, specifier);
  const tsPath = jsPath.replace(/\.js$/, ".ts");

  if (!fs.existsSync(jsPath) && fs.existsSync(tsPath)) {
    return nextResolve(specifier.replace(/\.js$/, ".ts"), context);
  }

  return nextResolve(specifier, context);
}
