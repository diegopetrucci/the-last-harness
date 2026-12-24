// Generated from scripts/lib/tlh-install-support-manifest.mts by scripts/runtime-typescript.mjs; edit the source, not this file.
const REQUIRED = "required";
const OPTIONAL = "optional";
const BASE_SUPPORT_FILES = Object.freeze([
    {
        variable: "TLH_INSTALL_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/tlh-install.mjs",
        tempPath: "tlh-install.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_SUPPORT_MANIFEST_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-support-manifest.mjs",
        tempPath: "lib/tlh-install-support-manifest.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_PACKAGE_SOURCE_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-package-source.mjs",
        tempPath: "lib/tlh-install-package-source.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_PATHS_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-paths.mjs",
        tempPath: "lib/tlh-install-paths.mjs",
        installName: "",
    },
    {
        variable: "TLH_SAFE_PROFILE_WRITE_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-safe-profile-write.mjs",
        tempPath: "lib/tlh-safe-profile-write.mjs",
        installName: "",
    },
    {
        variable: "TLH_SETTINGS_CAS_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-settings-cas.mjs",
        tempPath: "lib/tlh-settings-cas.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_UTILS_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-utils.mjs",
        tempPath: "lib/tlh-install-utils.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_GIT_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-git.mjs",
        tempPath: "lib/tlh-install-git.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_HERDR_APP_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-herdr-app.mjs",
        tempPath: "lib/tlh-install-herdr-app.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_SUBAGENTS_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-subagents.mjs",
        tempPath: "lib/tlh-install-subagents.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_NPM_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-npm.mjs",
        tempPath: "lib/tlh-install-npm.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_PROFILE_CLEANUP_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-profile-cleanup.mjs",
        tempPath: "lib/tlh-install-profile-cleanup.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_SUPPORT_FILES_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-support-files.mjs",
        tempPath: "lib/tlh-install-support-files.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_RUNTIME_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/tlh-install-runtime.mjs",
        tempPath: "lib/tlh-install-runtime.mjs",
        installName: "",
    },
    {
        variable: "PI_RUNTIME_PACKAGE_JSON",
        requirement: REQUIRED,
        relativePath: "config/pi-runtime/package.json",
        tempPath: "pi-runtime-package.json",
        installName: "",
    },
    {
        variable: "PI_RUNTIME_PACKAGE_LOCK",
        requirement: REQUIRED,
        relativePath: "config/pi-runtime/package-lock.json",
        tempPath: "pi-runtime-package-lock.json",
        installName: "",
    },
    {
        variable: "MERGE_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/merge-settings.mjs",
        tempPath: "merge-settings.mjs",
        installName: "",
    },
    {
        variable: "TLH_DEFAULTS_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/tlh-defaults.mjs",
        tempPath: "tlh-defaults.mjs",
        installName: "",
    },
    {
        variable: "NATIVE_MCP_CONVERT_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/native-mcp-convert.mjs",
        tempPath: "lib/native-mcp-convert.mjs",
        installName: "",
    },
    {
        variable: "NATIVE_MCP_CUTOVER_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/native-mcp-cutover.mjs",
        tempPath: "lib/native-mcp-cutover.mjs",
        installName: "",
    },
    {
        variable: "NATIVE_MCP_PROJECT_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/native-mcp-project.mjs",
        tempPath: "lib/native-mcp-project.mjs",
        installName: "",
    },
    {
        variable: "DEFAULT_EXTENSIONS_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/default-extensions.mjs",
        tempPath: "lib/default-extensions.mjs",
        installName: "",
    },
    {
        variable: "MCP_ADAPTER_CUTOVER_LIB",
        requirement: REQUIRED,
        relativePath: "scripts/lib/mcp-adapter-cutover.mjs",
        tempPath: "lib/mcp-adapter-cutover.mjs",
        installName: "",
    },
    {
        variable: "TLH_GNOSIS_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/tlh-gnosis.mjs",
        tempPath: "tlh-gnosis.mjs",
        installName: "",
    },
    {
        variable: "TLH_TICKETS_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/tlh-tickets.mjs",
        tempPath: "tlh-tickets.mjs",
        installName: "",
    },
    {
        variable: "TLH_RECOVER_UPDATE_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/tlh-recover-update.mjs",
        tempPath: "tlh-recover-update.mjs",
        installName: "recover-update.mjs",
    },
    {
        variable: "TLH_WRAPPER_SCRIPT",
        requirement: OPTIONAL,
        relativePath: "scripts/tlh-wrapper.mjs",
        tempPath: "tlh-wrapper.mjs",
        installName: "",
    },
    {
        variable: "TLH_INSTALL_STATE_SCRIPT",
        requirement: OPTIONAL,
        relativePath: "scripts/tlh-install-state.mjs",
        tempPath: "tlh-install-state.mjs",
        installName: "",
    },
    {
        variable: "DEFAULTS_FILE",
        requirement: REQUIRED,
        relativePath: "config/settings.defaults.json",
        tempPath: "settings.defaults.json",
        installName: "",
    },
    {
        variable: "DEFAULT_EXTENSIONS_FILE",
        requirement: REQUIRED,
        relativePath: "config/default-extensions.json",
        tempPath: "default-extensions.json",
        installName: "",
    },
    {
        // Copied into the Herdr.app home (never into `icons/`, which Herdr rewrites).
        variable: "TLH_HERDR_ICON_FILE",
        requirement: REQUIRED,
        relativePath: "config/herdr/tlh-mark.svg",
        tempPath: "herdr-tlh-mark.svg",
        installName: "",
    },
]);
const SETTINGS_SUPPORT_FILES = Object.freeze([
    {
        variable: "KEYBINDINGS_MERGE_SCRIPT",
        requirement: REQUIRED,
        relativePath: "scripts/merge-keybindings.mjs",
        tempPath: "merge-keybindings.mjs",
        installName: "",
    },
    {
        variable: "KEYBINDINGS_DEFAULTS_FILE",
        requirement: REQUIRED,
        relativePath: "config/keybindings.defaults.json",
        tempPath: "keybindings.defaults.json",
        installName: "",
    },
]);
function cloneSupportFile(file) {
    return { ...file };
}
export function supportFileManifest({ noSettings = false, } = {}) {
    const files = noSettings
        ? BASE_SUPPORT_FILES
        : [...BASE_SUPPORT_FILES, ...SETTINGS_SUPPORT_FILES];
    return files.map(cloneSupportFile);
}
function formatSupportFileManifestRow(file) {
    return [
        file.variable,
        file.requirement,
        file.relativePath,
        file.tempPath,
        file.installName || "",
    ].join("|");
}
export function formatSupportFileManifest(options = {}) {
    return supportFileManifest(options).map(formatSupportFileManifestRow).join("\n");
}
export function requiredSupportFiles(options = {}) {
    return supportFileManifest(options).filter((file) => file.requirement === REQUIRED);
}
export function installableSupportFiles(options = {}) {
    return supportFileManifest(options).filter((file) => Boolean(file.installName));
}
