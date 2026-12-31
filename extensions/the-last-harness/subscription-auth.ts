import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { isRecord } from "./common.js";

type SharedAuthSource = Partial<Pick<ModelRuntime, "getProvider" | "getProviderAuthStatus">>;
type RuntimeAuthSource = SharedAuthSource &
  Partial<Pick<ModelRuntime, "getAvailableSnapshot" | "isUsingOAuth">>;
type RegistryAuthSource = SharedAuthSource & {
  isUsingOAuth?(model: { provider: string }): boolean;
};

/**
 * Whether requests to `providerId` currently use a subscription login.
 *
 * Accepts a ModelRuntime, whose `isUsingOAuth` takes a provider id, or a
 * ModelRegistry facade, whose `isUsingOAuth` takes a model. Only reads cached
 * public auth metadata; it never resolves credentials. Anything other than a
 * configured stored credential is `false`, even with stale OAuth metadata.
 */
export function isUsingSubscriptionLogin(source: unknown, providerId: string): boolean {
  if (!isRecord(source)) {
    return false;
  }
  try {
    const shared = source as SharedAuthSource;
    // A runtime API key or removed login takes effect immediately, while the
    // OAuth snapshot only catches up after Pi synchronizes credential state.
    const status = shared.getProviderAuthStatus?.(providerId);
    if (status?.configured !== true || status.source !== "stored") {
      return false;
    }
    const usingOAuth =
      typeof source.getAvailableSnapshot === "function"
        ? (source as RuntimeAuthSource).isUsingOAuth?.(providerId)
        : (source as RegistryAuthSource).isUsingOAuth?.({ provider: providerId });
    return (
      usingOAuth === true && shared.getProvider?.(providerId)?.auth.oauth?.isSubscription === true
    );
  } catch {
    return false;
  }
}
