// Generated from extensions/the-last-harness/subscription-auth.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { isRecord } from "./common.js";
export function isUsingSubscriptionLogin(source, providerId) {
    if (!isRecord(source)) {
        return false;
    }
    try {
        const shared = source;
        const status = shared.getProviderAuthStatus?.(providerId);
        if (status?.configured !== true || status.source !== "stored") {
            return false;
        }
        const usingOAuth = typeof source.getAvailableSnapshot === "function"
            ? source.isUsingOAuth?.(providerId)
            : source.isUsingOAuth?.({ provider: providerId });
        return (usingOAuth === true && shared.getProvider?.(providerId)?.auth.oauth?.isSubscription === true);
    }
    catch {
        return false;
    }
}
