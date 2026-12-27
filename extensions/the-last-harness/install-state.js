// Generated from extensions/the-last-harness/install-state.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { TLH_REPO } from "./constants.js";
import { readTlhInstallState } from "./profile-state.js";
const STABLE_TRACK = "latest-release";
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const VALID_TRACKS = new Set([STABLE_TRACK, "pinned-tag", "ref", "custom"]);
const REF_REQUIRED_TRACKS = new Set([STABLE_TRACK, "pinned-tag", "ref"]);
function normalizedString(value) {
    if (typeof value !== "string") {
        return undefined;
    }
    const normalized = value.trim();
    return normalized ? normalized : undefined;
}
function isLocalPackageSource(value) {
    const source = normalizedString(value);
    if (!source) {
        return false;
    }
    const relativeDirectory = /^[a-z0-9_-]+\/[^@:#]+$/i.test(source) &&
        !/^localhost\//i.test(source) &&
        !/\.git$/i.test(source);
    const normalized = source.toLowerCase();
    return (relativeDirectory ||
        normalized === "." ||
        normalized === ".." ||
        normalized === "~" ||
        source.startsWith("./") ||
        source.startsWith("../") ||
        source.startsWith("~/") ||
        source.startsWith("/") ||
        source.startsWith("\\\\") ||
        /^[A-Za-z]:[\\/]/.test(source) ||
        normalized.startsWith("file:"));
}
function isDefaultPackageSource(state) {
    if (state?.packageSourceIsDefault === true) {
        return true;
    }
    if (state?.packageSourceIsDefault === false) {
        return false;
    }
    return undefined;
}
export function normalizedCommitSha(value) {
    const normalized = normalizedString(value)?.toLowerCase();
    return normalized && COMMIT_SHA_PATTERN.test(normalized) ? normalized : undefined;
}
export function classifyTlhInstallState(state) {
    const repo = normalizedString(state?.repo);
    const track = normalizedString(state?.track);
    const ref = normalizedString(state?.ref);
    const packageSource = normalizedString(state?.packageSource);
    const defaultPackageSource = isDefaultPackageSource(state);
    const mainCommitSubject = track === "ref" && ref === "main" ? normalizedString(state?.commitSubject) : undefined;
    const mainCommitSha = repo === TLH_REPO && track === "ref" && ref === "main" && defaultPackageSource === true
        ? normalizedCommitSha(state?.commitSha)
        : undefined;
    if (!repo ||
        !track ||
        !VALID_TRACKS.has(track) ||
        !packageSource ||
        defaultPackageSource === undefined) {
        return {
            kind: "unknown",
            summary: "TLH install metadata is missing or invalid.",
        };
    }
    if (REF_REQUIRED_TRACKS.has(track) && !ref) {
        return {
            kind: "unknown",
            summary: "TLH install metadata is missing or invalid.",
        };
    }
    if (repo !== TLH_REPO) {
        return {
            kind: "non-default-repo",
            summary: "TLH is installed from a non-default repository.",
            detail: repo,
        };
    }
    if (track === "pinned-tag" && ref) {
        return {
            kind: "pinned-tag",
            summary: "TLH is pinned to a specific release tag.",
            detail: ref,
        };
    }
    if (track === "ref" && ref) {
        return {
            kind: "ref",
            summary: "TLH follows a non-stable git ref.",
            detail: ref,
            ...(mainCommitSubject ? { commitSubject: mainCommitSubject } : {}),
            ...(mainCommitSha ? { commitSha: mainCommitSha } : {}),
        };
    }
    if (defaultPackageSource === false) {
        return {
            kind: "custom-package-source",
            summary: "TLH uses a custom package source.",
            detail: packageSource,
        };
    }
    if (track === STABLE_TRACK) {
        return undefined;
    }
    return {
        kind: "custom-track",
        summary: "TLH uses a custom update track.",
        detail: track,
    };
}
export function readTlhInstallNotice() {
    return classifyTlhInstallState(readTlhInstallState());
}
export function formatTlhInstallNoticeTrackLabel(notice) {
    if (notice.kind === "unknown") {
        return "unknown";
    }
    if (notice.kind === "custom-package-source" &&
        isLocalPackageSource(normalizedString(notice.detail))) {
        return "local";
    }
    if ((notice.kind === "pinned-tag" || notice.kind === "ref") && normalizedString(notice.detail)) {
        return normalizedString(notice.detail) || "custom";
    }
    return "custom";
}
