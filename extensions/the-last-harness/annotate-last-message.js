// Generated from extensions/the-last-harness/annotate-last-message.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { openQuietGlimpse, AnnotationWindows, ANNOTATION_CLOSE_DELAY_MS, } from "../shared/quiet-glimpse.js";
import { composeAnnotateLastMessagePrompt, hasAnnotateLastMessageFeedback, } from "./annotate-last-message/prompt.js";
import { findLastAssistantMessage } from "./annotate-last-message/session.js";
import { buildAnnotateLastMessageHtml } from "./annotate-last-message/ui.js";
function isInlineComment(value) {
    return (typeof value === "object" &&
        value != null &&
        "line" in value &&
        typeof value.line === "number" &&
        Number.isInteger(value.line) &&
        value.line > 0 &&
        "body" in value &&
        typeof value.body === "string");
}
function isSectionComment(value) {
    return (typeof value === "object" &&
        value != null &&
        "sectionId" in value &&
        typeof value.sectionId === "string" &&
        "body" in value &&
        typeof value.body === "string");
}
function isSubmitPayload(value) {
    return (typeof value === "object" &&
        value != null &&
        "type" in value &&
        value.type === "submit" &&
        "overallComment" in value &&
        typeof value.overallComment === "string" &&
        "inlineComments" in value &&
        Array.isArray(value.inlineComments) &&
        value.inlineComments.every(isInlineComment) &&
        "sectionComments" in value &&
        Array.isArray(value.sectionComments) &&
        value.sectionComments.every(isSectionComment));
}
function isCancelPayload(value) {
    return typeof value === "object" && value != null && "type" in value && value.type === "cancel";
}
const USAGE_MESSAGE = "Usage: /annotate-last-message [N] (N = positive integer, 1 = latest reply).";
export function buildAnnotateLastMessageCommand(dependencies) {
    const openAnnotationWindow = dependencies.openAnnotationWindow ?? openQuietGlimpse;
    const setTimer = dependencies.setTimeoutFn ?? setTimeout;
    const clearTimer = dependencies.clearTimeoutFn ?? clearTimeout;
    const sendUserMessage = dependencies.sendUserMessage;
    const windows = new AnnotationWindows();
    async function openWindowForContext(ctx, n) {
        if (!ctx.hasUI) {
            ctx.ui.notify("annotate-last-message requires interactive mode.", "error");
            return;
        }
        if (windows.busy) {
            ctx.ui.notify("A last-message annotation window is already open.", "warning");
            return;
        }
        const messageResult = findLastAssistantMessage(ctx.sessionManager.getBranch(), n);
        if (messageResult.ok === false) {
            ctx.ui.notify(messageResult.message, "error");
            return;
        }
        const messageData = messageResult.data;
        const generation = windows.begin();
        try {
            const html = buildAnnotateLastMessageHtml(messageData, dependencies.getTheme);
            const window = await openAnnotationWindow(html, {
                width: 1440,
                height: 980,
                title: "TLH annotate last message",
            });
            if (!windows.attach(window, generation))
                return;
            const terminalMessagePromise = new Promise((resolve, reject) => {
                let settled = false;
                let closeTimer = null;
                const cleanup = () => {
                    if (closeTimer != null) {
                        clearTimer(closeTimer);
                        closeTimer = null;
                    }
                    window.removeListener("message", onMessage);
                    window.removeListener("closed", onClosed);
                    window.removeListener("error", onError);
                    windows.release(window);
                };
                const settle = (value) => {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    resolve(value);
                };
                const onMessage = (data) => {
                    if (isSubmitPayload(data) || isCancelPayload(data)) {
                        settle(data);
                    }
                };
                const onClosed = () => {
                    if (settled || closeTimer != null)
                        return;
                    closeTimer = setTimer(() => {
                        closeTimer = null;
                        settle(null);
                    }, ANNOTATION_CLOSE_DELAY_MS);
                };
                const onError = (error) => {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    reject(error);
                };
                window.on("message", onMessage);
                window.on("closed", onClosed);
                window.on("error", onError);
            });
            void (async (windowMessageSource, sourceData, windowLifecycleGeneration) => {
                try {
                    const result = await terminalMessagePromise;
                    if (windows.suppressed(windowMessageSource))
                        return;
                    if (!windows.current(windowLifecycleGeneration))
                        return;
                    if (result == null)
                        return;
                    if (result.type === "cancel") {
                        ctx.ui.notify("Annotation cancelled.", "info");
                        return;
                    }
                    if (!hasAnnotateLastMessageFeedback(result)) {
                        ctx.ui.notify("No annotation feedback submitted.", "info");
                        return;
                    }
                    const prompt = composeAnnotateLastMessagePrompt(sourceData, result);
                    sendUserMessage(prompt, { deliverAs: "followUp" });
                    ctx.ui.notify("Annotation feedback sent to the agent.", "info");
                }
                catch (error) {
                    if (windows.suppressed(windowMessageSource))
                        return;
                    if (!windows.current(windowLifecycleGeneration))
                        return;
                    const message = error instanceof Error ? error.message : String(error);
                    ctx.ui.notify(`Annotation failed: ${message}`, "error");
                }
            })(window, messageData, generation);
            ctx.ui.notify("Opened native annotation window.", "info");
        }
        catch (error) {
            if (!windows.current(generation)) {
                return;
            }
            windows.close();
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Annotation failed: ${message}`, "error");
        }
        finally {
            windows.finishOpening(generation);
        }
    }
    return {
        handler: async (args, ctx) => {
            const trimmed = (args ?? "").trim();
            let n = 1;
            if (trimmed.length > 0) {
                if (!/^[1-9][0-9]*$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
                    ctx.ui.notify(USAGE_MESSAGE, "error");
                    return;
                }
                n = Number(trimmed);
            }
            await openWindowForContext(ctx, n);
        },
        handleSessionShutdown: () => {
            windows.shutdown();
        },
    };
}
