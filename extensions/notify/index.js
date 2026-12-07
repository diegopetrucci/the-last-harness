// Generated from extensions/notify/index.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { wrapTmuxPassthrough } from "../shared/tmux-passthrough.js";
import { TLH_EFFECTIVE_ACTIVITY_EVENT } from "../shared/tlh-effective-activity.js";
const DEFAULT_CONFIG = {
    enabled: true,
    onlyWhenInteractive: true,
    suppressWhileActive: true,
    title: "tlh",
    body: "Ready for input",
    channels: {
        terminal: true,
        desktop: true,
        bell: true,
        sound: false,
    },
    terminal: {
        backend: "auto",
    },
    desktop: {
        backend: "auto",
    },
    sound: {
        backend: "auto",
        name: "Glass",
        linuxSoundId: "complete",
        frequencyHz: 1000,
        durationMs: 250,
        command: "",
    },
};
const TERMINAL_BACKENDS = ["auto", "osc777", "osc99", "none"];
const DESKTOP_BACKENDS = ["auto", "macos", "linux", "windows-toast", "none"];
const SOUND_BACKENDS = ["auto", "macos", "linux", "windows-beep", "command", "none"];
function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readStringEnum(value, allowed) {
    if (typeof value !== "string")
        return undefined;
    for (const candidate of allowed) {
        if (value === candidate)
            return candidate;
    }
    return undefined;
}
function readFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function narrowChannels(value) {
    const channels = {};
    if (typeof value.terminal === "boolean")
        channels.terminal = value.terminal;
    if (typeof value.desktop === "boolean")
        channels.desktop = value.desktop;
    if (typeof value.bell === "boolean")
        channels.bell = value.bell;
    if (typeof value.sound === "boolean")
        channels.sound = value.sound;
    return channels;
}
function narrowTerminal(value) {
    const backend = readStringEnum(value.backend, TERMINAL_BACKENDS);
    return backend === undefined ? {} : { backend };
}
function narrowDesktop(value) {
    const backend = readStringEnum(value.backend, DESKTOP_BACKENDS);
    return backend === undefined ? {} : { backend };
}
function narrowSound(value) {
    const sound = {};
    const backend = readStringEnum(value.backend, SOUND_BACKENDS);
    if (backend !== undefined)
        sound.backend = backend;
    if (typeof value.name === "string")
        sound.name = value.name;
    if (typeof value.linuxSoundId === "string")
        sound.linuxSoundId = value.linuxSoundId;
    const frequencyHz = readFiniteNumber(value.frequencyHz);
    if (frequencyHz !== undefined)
        sound.frequencyHz = frequencyHz;
    const durationMs = readFiniteNumber(value.durationMs);
    if (durationMs !== undefined)
        sound.durationMs = durationMs;
    if (typeof value.command === "string")
        sound.command = value.command;
    return sound;
}
function narrowNotifyConfig(value) {
    if (!isPlainObject(value))
        return {};
    const patch = {};
    if (typeof value.enabled === "boolean")
        patch.enabled = value.enabled;
    if (typeof value.onlyWhenInteractive === "boolean") {
        patch.onlyWhenInteractive = value.onlyWhenInteractive;
    }
    if (typeof value.suppressWhileActive === "boolean") {
        patch.suppressWhileActive = value.suppressWhileActive;
    }
    if (typeof value.title === "string")
        patch.title = value.title;
    if (typeof value.body === "string")
        patch.body = value.body;
    if (isPlainObject(value.channels))
        patch.channels = narrowChannels(value.channels);
    if (isPlainObject(value.terminal))
        patch.terminal = narrowTerminal(value.terminal);
    if (isPlainObject(value.desktop))
        patch.desktop = narrowDesktop(value.desktop);
    if (isPlainObject(value.sound))
        patch.sound = narrowSound(value.sound);
    return patch;
}
function readConfigFile(path) {
    if (!existsSync(path))
        return {};
    try {
        const parsed = JSON.parse(readFileSync(path, "utf-8"));
        return narrowNotifyConfig(parsed);
    }
    catch (error) {
        console.error(`Warning: Could not parse ${path}: ${error}`);
        return {};
    }
}
function mergeConfig(base, overrides) {
    return {
        ...base,
        ...overrides,
        channels: {
            ...base.channels,
            ...overrides.channels,
        },
        terminal: {
            ...base.terminal,
            ...overrides.terminal,
        },
        desktop: {
            ...base.desktop,
            ...overrides.desktop,
        },
        sound: {
            ...base.sound,
            ...overrides.sound,
        },
    };
}
function canReadProjectConfig(ctx) {
    return typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted();
}
function loadConfig(ctx) {
    const globalConfig = readConfigFile(join(getAgentDir(), "extensions", "notify.json"));
    const projectConfig = canReadProjectConfig(ctx)
        ? readConfigFile(join(ctx.cwd, CONFIG_DIR_NAME, "notify.json"))
        : {};
    return mergeConfig(mergeConfig(DEFAULT_CONFIG, globalConfig), projectConfig);
}
function powershellString(value) {
    return `'${value.replace(/'/g, "''")}'`;
}
function windowsToastScript(title, body) {
    const type = "Windows.UI.Notifications";
    const mgr = `[${type}.ToastNotificationManager, ${type}, ContentType = WindowsRuntime]`;
    const template = `[${type}.ToastTemplateType]::ToastText01`;
    const toast = `[${type}.ToastNotification]::new($xml)`;
    return [
        `${mgr} > $null`,
        `$xml = [${type}.ToastNotificationManager]::GetTemplateContent(${template})`,
        `$xml.GetElementsByTagName('text')[0].AppendChild($xml.CreateTextNode(${powershellString(body)})) > $null`,
        `[${type}.ToastNotificationManager]::CreateToastNotifier(${powershellString(title)}).Show(${toast})`,
    ].join("; ");
}
const writeStdout = (sequence) => {
    process.stdout.write(sequence);
};
function notifyOSC777(title, body, write = writeStdout) {
    write(`\x1b]777;notify;${title};${body}\x07`);
}
function notifyOSC99(title, body, write = writeStdout) {
    write(`\x1b]99;i=1:d=0;${title}\x1b\\`);
    write(`\x1b]99;i=1:p=body;${body}\x1b\\`);
}
function ringBell() {
    process.stdout.write("\x07");
}
function runCommand(command, args) {
    return new Promise((resolve) => {
        execFile(command, args, (error) => resolve(!error));
    });
}
function runShellCommand(command) {
    if (process.platform === "win32") {
        return runCommand("cmd.exe", ["/d", "/s", "/c", command]);
    }
    return runCommand(process.env.SHELL || "/bin/sh", ["-lc", command]);
}
function detectTerminalBackend(config) {
    if (config.terminal.backend !== "auto")
        return config.terminal.backend;
    if (process.env.KITTY_WINDOW_ID)
        return "osc99";
    return "osc777";
}
function detectDesktopBackend(config) {
    if (config.desktop.backend !== "auto")
        return config.desktop.backend;
    if (process.env.WT_SESSION || process.env.WSL_DISTRO_NAME)
        return "windows-toast";
    if (process.platform === "darwin")
        return "macos";
    if (process.platform === "linux")
        return "linux";
    if (process.platform === "win32")
        return "windows-toast";
    return "none";
}
function detectSoundBackend(config) {
    if (config.sound.backend !== "auto")
        return config.sound.backend;
    if (process.env.WT_SESSION || process.platform === "win32" || process.env.WSL_DISTRO_NAME)
        return "windows-beep";
    if (process.platform === "darwin")
        return "macos";
    if (process.platform === "linux")
        return "linux";
    return "none";
}
function sendTerminalNotification(title, body, backend, write = writeStdout, env = process.env) {
    const writeWrapped = (sequence) => write(wrapTmuxPassthrough(sequence, env));
    if (backend === "osc99") {
        notifyOSC99(title, body, writeWrapped);
        return;
    }
    if (backend === "osc777") {
        notifyOSC777(title, body, writeWrapped);
    }
}
function appleScriptString(value) {
    return JSON.stringify(value);
}
function sendDesktopNotification(title, body, backend) {
    if (backend === "windows-toast") {
        return runCommand("powershell.exe", [
            "-NoProfile",
            "-Command",
            windowsToastScript(title, body),
        ]);
    }
    if (backend === "macos") {
        return runCommand("osascript", [
            "-e",
            `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`,
        ]);
    }
    if (backend === "linux") {
        return runCommand("notify-send", [title, body]);
    }
    return Promise.resolve(false);
}
async function playSound(config, backend) {
    if (backend === "command") {
        if (!config.sound.command.trim())
            return false;
        return runShellCommand(config.sound.command);
    }
    if (backend === "windows-beep") {
        return runCommand("powershell.exe", [
            "-NoProfile",
            "-Command",
            `[console]::beep(${config.sound.frequencyHz}, ${config.sound.durationMs})`,
        ]);
    }
    if (backend === "macos") {
        return runCommand("afplay", [`/System/Library/Sounds/${config.sound.name}.aiff`]);
    }
    if (backend === "linux") {
        const soundId = config.sound.linuxSoundId;
        const viaCanberra = await runCommand("canberra-gtk-play", ["-i", soundId]);
        if (viaCanberra)
            return true;
        return runCommand("paplay", [`/usr/share/sounds/freedesktop/stereo/${soundId}.oga`]);
    }
    return false;
}
function isActivityPayload(data) {
    return (typeof data === "object" &&
        data !== null &&
        "activeAsyncJobIds" in data &&
        Array.isArray(data.activeAsyncJobIds));
}
const DEFAULT_SETTLE_DEBOUNCE_MS = 300;
export function createNotifyExtension(options = {}) {
    const setTimeoutImpl = options.setTimeout ?? setTimeout;
    const clearTimeoutImpl = options.clearTimeout ?? clearTimeout;
    const settleDebounceMs = options.settleDebounceMs ?? DEFAULT_SETTLE_DEBOUNCE_MS;
    const onNotify = options.onNotify;
    return function notifyExtension(pi) {
        let latestActiveAsyncJobIds = undefined;
        let debounceTimer;
        let activityUnsubscribe;
        let pendingSettleCtx;
        const sendNotification = async (config) => {
            if (onNotify) {
                onNotify();
                return;
            }
            const tasks = [];
            if (config.channels.terminal) {
                sendTerminalNotification(config.title, config.body, detectTerminalBackend(config), options.terminalWrite, options.env);
            }
            if (config.channels.desktop) {
                tasks.push(sendDesktopNotification(config.title, config.body, detectDesktopBackend(config)));
            }
            if (config.channels.bell) {
                ringBell();
            }
            if (config.channels.sound) {
                tasks.push(playSound(config, detectSoundBackend(config)));
            }
            if (tasks.length > 0) {
                await Promise.allSettled(tasks);
            }
        };
        const fireSettleNotification = async (ctx) => {
            const config = loadConfig(ctx);
            if (!config.enabled)
                return;
            if (config.onlyWhenInteractive && !ctx.hasUI)
                return;
            if (typeof ctx.isIdle === "function" && !ctx.isIdle())
                return;
            if (config.suppressWhileActive &&
                latestActiveAsyncJobIds !== undefined &&
                latestActiveAsyncJobIds.length > 0) {
                pendingSettleCtx = ctx;
                return;
            }
            await sendNotification(config);
        };
        if (pi.events) {
            activityUnsubscribe = pi.events.on(TLH_EFFECTIVE_ACTIVITY_EVENT, (data) => {
                if (isActivityPayload(data)) {
                    latestActiveAsyncJobIds = data.activeAsyncJobIds;
                    if (pendingSettleCtx !== undefined && data.activeAsyncJobIds.length === 0) {
                        const ctx = pendingSettleCtx;
                        pendingSettleCtx = undefined;
                        if (debounceTimer !== undefined) {
                            clearTimeoutImpl(debounceTimer);
                        }
                        debounceTimer = setTimeoutImpl(async () => {
                            debounceTimer = undefined;
                            await fireSettleNotification(ctx);
                        }, settleDebounceMs);
                    }
                }
            });
        }
        pi.on("session_shutdown", () => {
            if (debounceTimer !== undefined) {
                clearTimeoutImpl(debounceTimer);
                debounceTimer = undefined;
            }
            pendingSettleCtx = undefined;
            if (activityUnsubscribe) {
                try {
                    activityUnsubscribe();
                }
                catch {
                }
                activityUnsubscribe = undefined;
            }
        });
        pi.on("before_agent_start", () => {
            pendingSettleCtx = undefined;
            if (debounceTimer !== undefined) {
                clearTimeoutImpl(debounceTimer);
                debounceTimer = undefined;
            }
        });
        pi.on("agent_settled", (event, ctx) => {
            pendingSettleCtx = undefined;
            if (debounceTimer !== undefined) {
                clearTimeoutImpl(debounceTimer);
                debounceTimer = undefined;
            }
            if (event?.aborted === true)
                return;
            debounceTimer = setTimeoutImpl(async () => {
                debounceTimer = undefined;
                await fireSettleNotification({
                    cwd: ctx.cwd,
                    hasUI: ctx.hasUI,
                    isProjectTrusted: ctx.isProjectTrusted,
                    isIdle: ctx.isIdle,
                });
            }, settleDebounceMs);
        });
    };
}
export default createNotifyExtension();
