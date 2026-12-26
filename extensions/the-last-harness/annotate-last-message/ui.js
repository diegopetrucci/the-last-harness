// Generated from extensions/the-last-harness/annotate-last-message/ui.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { escapeInlineScriptSource, inlineJson, renderAnnotationHtml, } from "../../shared/annotation-html.js";
import { getThemeCssVars } from "./theme.js";
const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = join(__dirname, "web");
function buildThemeCssBlock(vars) {
    const declarations = Object.entries(vars)
        .map(([k, v]) => `  ${k}: ${v};`)
        .join("\n");
    return `:root {\n${declarations}\n}`;
}
export function buildAnnotateLastMessageHtml(data, getters) {
    const templateHtml = readFileSync(join(webDir, "index.html"), "utf8");
    const mdRendererJs = escapeInlineScriptSource(readFileSync(join(webDir, "md-renderer.js"), "utf8"));
    const appJs = escapeInlineScriptSource(readFileSync(join(webDir, "app.js"), "utf8"));
    return renderAnnotationHtml(templateHtml, {
        '"__INLINE_DATA__"': inlineJson(data),
        __INLINE_MD_RENDERER_JS__: mdRendererJs,
        __INLINE_JS__: appJs,
        __INLINE_THEME__: buildThemeCssBlock(getThemeCssVars(getters)),
    });
}
