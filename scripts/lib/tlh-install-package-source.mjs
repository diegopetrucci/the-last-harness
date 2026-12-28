// Generated from scripts/lib/tlh-install-package-source.mts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const GITHUB_SOURCE = /^((?:(?:(?:https?|ssh|git):\/\/(?:[^/@]+@)?)?github\.com\/|git@github\.com:)[\w.-]+\/[\w.-]+)(?:\/tree\/([^/?#]+)\/?|\/?[@#]([^#]+)|\/)$/i;
function splitGitRef(url) {
    // Pi treats a GitHub tree URL as a checkout of the repository at a ref.
    // Only infer a single path component here. Additional ones may describe a
    // directory within a branch. Slash-containing refs can use @ or %2F.
    const github = url.match(GITHUB_SOURCE);
    if (github) {
        const repo = github[1];
        const selector = github[2] ?? github[3];
        if (!selector)
            return { repo };
        try {
            return { repo, ref: decodeURIComponent(selector) };
        }
        catch {
            // Preserve literal percent signs in refs that are not URL encoded.
            return { repo, ref: selector };
        }
    }
    const hashSeparator = url.lastIndexOf("#");
    if (hashSeparator >= 0) {
        const repo = url.slice(0, hashSeparator);
        const ref = url.slice(hashSeparator + 1);
        if (repo && ref)
            return { repo, ref };
    }
    const scpLikeMatch = url.match(/^git@([^:]+):(.+)$/);
    if (scpLikeMatch) {
        const pathWithMaybeRef = scpLikeMatch[2] || "";
        const refSeparator = pathWithMaybeRef.indexOf("@");
        if (refSeparator < 0)
            return { repo: url };
        const repoPath = pathWithMaybeRef.slice(0, refSeparator);
        const ref = pathWithMaybeRef.slice(refSeparator + 1);
        if (!repoPath || !ref)
            return { repo: url };
        return { repo: `git@${scpLikeMatch[1] || ""}:${repoPath}`, ref };
    }
    if (url.includes("://")) {
        try {
            const parsed = new URL(url);
            const pathWithMaybeRef = parsed.pathname.replace(/^\/+/, "");
            const refSeparator = pathWithMaybeRef.indexOf("@");
            if (refSeparator < 0)
                return { repo: url };
            const repoPath = pathWithMaybeRef.slice(0, refSeparator);
            const ref = pathWithMaybeRef.slice(refSeparator + 1);
            if (!repoPath || !ref)
                return { repo: url };
            parsed.pathname = `/${repoPath}`;
            return { repo: parsed.toString().replace(/\/$/, ""), ref };
        }
        catch {
            return { repo: url };
        }
    }
    const slashIndex = url.indexOf("/");
    if (slashIndex < 0)
        return { repo: url };
    const host = url.slice(0, slashIndex);
    const pathWithMaybeRef = url.slice(slashIndex + 1);
    const refSeparator = pathWithMaybeRef.indexOf("@");
    if (refSeparator < 0)
        return { repo: url };
    const repoPath = pathWithMaybeRef.slice(0, refSeparator);
    const ref = pathWithMaybeRef.slice(refSeparator + 1);
    if (!repoPath || !ref)
        return { repo: url };
    return { repo: `${host}/${repoPath}`, ref };
}
export function parseGitSource(source) {
    const trimmed = String(source ?? "").trim();
    if (!trimmed)
        return undefined;
    const hasPiGitPrefix = trimmed.startsWith("git:") && !/^git:\/\//i.test(trimmed);
    const url = hasPiGitPrefix ? trimmed.slice(4).trim() : trimmed;
    if (!hasPiGitPrefix && !/^(https?|ssh|git):\/\//i.test(url) && !url.startsWith("git@"))
        return undefined;
    const { repo: repoWithoutRef, ref } = splitGitRef(url);
    let repo = repoWithoutRef;
    let host;
    let repoPath;
    const scpLikeMatch = repoWithoutRef.match(/^git@([^:]+):(.+)$/);
    if (scpLikeMatch) {
        host = scpLikeMatch[1] || "";
        repoPath = scpLikeMatch[2] || "";
    }
    else if (/^(https?|ssh|git):\/\//i.test(repoWithoutRef)) {
        try {
            const parsed = new URL(repoWithoutRef);
            host = parsed.hostname;
            repoPath = parsed.pathname.replace(/^\/+/, "");
        }
        catch {
            return undefined;
        }
    }
    else {
        const slashIndex = repoWithoutRef.indexOf("/");
        if (slashIndex < 0)
            return undefined;
        host = repoWithoutRef.slice(0, slashIndex);
        repoPath = repoWithoutRef.slice(slashIndex + 1);
        if (!host.includes(".") && host !== "localhost")
            return undefined;
        repo = `https://${repoWithoutRef}`;
    }
    const normalizedPath = repoPath.replace(/\.git$/, "").replace(/^\/+/, "");
    if (!host || !normalizedPath || normalizedPath.split("/").length < 2)
        return undefined;
    return { repo, host, path: normalizedPath, ref };
}
export function criticalGitSourceSpec(source, { agentDir = "" } = {}) {
    const parsed = parseGitSource(source);
    if (!parsed)
        return undefined;
    return {
        targetDir: join(agentDir, "git", parsed.host, parsed.path),
        repo: parsed.repo,
        ref: parsed.ref || "",
    };
}
export function gitSourceInstallSource(source, options = {}) {
    const text = String(source ?? "");
    const spec = criticalGitSourceSpec(text, options);
    if (!spec?.ref)
        return text;
    const github = text
        .trim()
        .replace(/^git:(?!\/\/)/, "")
        .trim()
        .match(GITHUB_SOURCE);
    // Pi needs a cloneable URL for tree links and hash refs. Only GitHub
    // selectors were decoded in splitGitRef, so encode those before Pi parses them.
    if (github?.[2] || text.includes("#")) {
        const ref = github ? encodeURIComponent(spec.ref) : spec.ref;
        return `git:${spec.repo}@${ref}`;
    }
    return text;
}
export function isLocalPackageSource(source) {
    const trimmed = String(source ?? "").trim();
    return (!trimmed.startsWith("npm:") &&
        !trimmed.startsWith("git:") &&
        !trimmed.startsWith("github:") &&
        !trimmed.startsWith("http:") &&
        !trimmed.startsWith("https:") &&
        !trimmed.startsWith("ssh:"));
}
function resolveSupportedFilePackageSource(source) {
    if (!source.startsWith("file:"))
        return "";
    const filePath = source.slice(5);
    if (!filePath)
        return "";
    if (filePath.startsWith("//")) {
        try {
            const parsed = new URL(source);
            if (parsed.protocol !== "file:" || (parsed.host && parsed.host !== "localhost"))
                return "";
            return fileURLToPath(parsed);
        }
        catch {
            return "";
        }
    }
    if (isAbsolute(filePath))
        return filePath;
    return "";
}
export function packageSourcePiSource(source, options = {}) {
    const text = String(source ?? "");
    const supportedFilePath = resolveSupportedFilePackageSource(text);
    if (supportedFilePath)
        return supportedFilePath;
    return gitSourceInstallSource(text, options);
}
function resolveLocalPackageSource(source, { agentDir = "", homeDir = homedir() } = {}) {
    const text = String(source ?? "");
    const supportedFilePath = resolveSupportedFilePackageSource(text);
    if (supportedFilePath)
        return supportedFilePath;
    if (text === "~")
        return homeDir;
    if (text.startsWith("~/"))
        return join(homeDir, text.slice(2));
    if (text.startsWith("~"))
        return join(homeDir, text.slice(1));
    return resolve(agentDir, text);
}
export function packageSourceInstallDir(source, options = {}) {
    const spec = criticalGitSourceSpec(source, options);
    if (spec)
        return spec.targetDir;
    const trimmed = String(source ?? "").trim();
    if (trimmed && isLocalPackageSource(trimmed))
        return resolveLocalPackageSource(trimmed, options);
    return "";
}
/** Pi keeps this file next to a checkout while it replaces the contents, and rebuilds a checkout that still has it. */
export function piUpdateMarkerPath(targetDir) {
    return join(dirname(targetDir), `.${basename(targetDir)}.pi-update-incomplete`);
}
