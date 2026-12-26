// Generated from extensions/annotate-git-diff/ui.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { escapeInlineScriptSource, inlineJson, renderAnnotationHtml, } from "../shared/annotation-html.js";
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = join(__dirname, "web");
function escapeInlineStyleSource(value) {
    return value.replace(/<\/(style)/gi, "<\\/$1");
}
function safeReadResolvedAsset(specifier) {
    return readFileSync(require.resolve(specifier), "utf8");
}
function resolveMonacoEditorWorkerJs(monacoBasePath) {
    const assetsDir = join(monacoBasePath, "assets");
    if (existsSync(assetsDir)) {
        const editorWorkerAsset = readdirSync(assetsDir)
            .sort()
            .find((entry) => /^editor\.worker[-.].*\.js$/.test(entry));
        if (editorWorkerAsset) {
            return readFileSync(join(assetsDir, editorWorkerAsset), "utf8");
        }
    }
    throw new Error(`Unable to locate Monaco editor worker under ${monacoBasePath}`);
}
function resolveMonacoRuntimeJs(monacoBasePath, monacoEntryPath) {
    const excludedFiles = new Set([
        join(monacoBasePath, "loader.js"),
        join(monacoBasePath, "editor", "editor.main.js"),
        monacoEntryPath,
    ]);
    const scripts = [];
    const visit = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
            const entryPath = join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === "assets")
                    continue;
                if (entryPath === join(monacoBasePath, "nls", "lang"))
                    continue;
                visit(entryPath);
                continue;
            }
            if (!entry.isFile() || !entry.name.endsWith(".js") || excludedFiles.has(entryPath)) {
                continue;
            }
            scripts.push(readFileSync(entryPath, "utf8"));
        }
    };
    visit(monacoBasePath);
    return scripts.join("\n");
}
function resolveReviewUiAssets() {
    try {
        const tailwindBrowserJs = safeReadResolvedAsset("@tailwindcss/browser");
        const monacoEntryPath = require.resolve("monaco-editor");
        const monacoBasePath = dirname(monacoEntryPath);
        const monacoLoaderJs = readFileSync(join(monacoBasePath, "loader.js"), "utf8");
        const monacoEntryJs = readFileSync(monacoEntryPath, "utf8");
        const monacoEditorCssPath = join(monacoBasePath, "editor", "editor.main.css");
        const monacoEditorCss = existsSync(monacoEditorCssPath)
            ? readFileSync(monacoEditorCssPath, "utf8")
            : "";
        const monacoWorkerJs = resolveMonacoEditorWorkerJs(monacoBasePath);
        const monacoRuntimeJs = resolveMonacoRuntimeJs(monacoBasePath, monacoEntryPath);
        const monacoBaseUrl = pathToFileURL(dirname(monacoBasePath) + "/").href;
        return {
            tailwindBrowserJs,
            monacoLoaderJs,
            monacoEntryJs,
            monacoEditorCss,
            monacoWorkerJs,
            monacoRuntimeJs,
            monacoBaseUrl,
            bootstrapError: null,
        };
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            tailwindBrowserJs: "",
            monacoLoaderJs: "",
            monacoEntryJs: "",
            monacoEditorCss: "",
            monacoWorkerJs: "",
            monacoRuntimeJs: "",
            monacoBaseUrl: "",
            bootstrapError: `Unable to load packaged review UI assets: ${message}`,
        };
    }
}
export function buildReviewHtml(data) {
    const templateHtml = readFileSync(join(webDir, "index.html"), "utf8");
    const reviewNavigationJs = escapeInlineScriptSource(readFileSync(join(webDir, "review-navigation.js"), "utf8"));
    const reviewStateJs = escapeInlineScriptSource(readFileSync(join(webDir, "review-state.js"), "utf8"));
    const appJs = escapeInlineScriptSource(readFileSync(join(webDir, "app.js"), "utf8"));
    const assets = resolveReviewUiAssets();
    const monacoBaseUrlConfig = assets.monacoBaseUrl
        ? `require.config({baseUrl:${inlineJson(assets.monacoBaseUrl)}});\n`
        : "";
    return renderAnnotationHtml(templateHtml, {
        '"__INLINE_DATA__"': inlineJson(data),
        __INLINE_ASSET_CONFIG__: inlineJson({ bootstrapError: assets.bootstrapError }),
        __INLINE_TAILWIND_JS__: escapeInlineScriptSource(assets.tailwindBrowserJs),
        __INLINE_MONACO_EDITOR_CSS__: escapeInlineStyleSource(assets.monacoEditorCss),
        __INLINE_MONACO_LOADER_JS__: escapeInlineScriptSource(assets.monacoLoaderJs),
        __INLINE_MONACO_ENTRY_JS__: monacoBaseUrlConfig + escapeInlineScriptSource(assets.monacoEntryJs),
        __INLINE_MONACO_RUNTIME_JS__: escapeInlineScriptSource(assets.monacoRuntimeJs),
        __INLINE_MONACO_WORKER_SOURCE_JSON__: inlineJson(assets.monacoWorkerJs),
        __INLINE_REVIEW_STATE_JS__: reviewStateJs,
        __INLINE_REVIEW_NAVIGATION_JS__: reviewNavigationJs,
        __INLINE_JS__: appJs,
    });
}
