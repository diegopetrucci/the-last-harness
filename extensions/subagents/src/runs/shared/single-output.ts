import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { OutputMode, SavedOutputReference } from "../../shared/types.ts";

const SINGLE_OUTPUT_INSTRUCTION_PREFIX = "Write your findings to exactly this path:";
const SINGLE_OUTPUT_INSTRUCTION_OPTIONAL_LABEL = String.raw`(?:\*\*Output:\*\*\s*)?`;
const SINGLE_OUTPUT_INSTRUCTION_PATTERN =
  "(?:The harness will save your final response to:|Write your findings to(?: exactly this path)?:)";
const SINGLE_OUTPUT_INSTRUCTION_TARGET_PATTERN = new RegExp(
  String.raw`${SINGLE_OUTPUT_INSTRUCTION_OPTIONAL_LABEL}${SINGLE_OUTPUT_INSTRUCTION_PATTERN}\s*(\S+)`,
  "i",
);

export function extractSingleOutputInstructionTarget(text: string): string | undefined {
  const match = text.match(SINGLE_OUTPUT_INSTRUCTION_TARGET_PATTERN);
  return match?.[1]?.trim() || undefined;
}

export type SingleOutputSnapshot =
  | { exists: false }
  | { exists: true; mtimeMs: number; size: number; digest: string }
  | { error: string };

export function normalizeSingleOutputOverride(
  output: string | boolean | undefined,
  defaultOutput: string | undefined,
): string | false | undefined {
  if (output === false || output === "false") return false;
  if (output === true || output === "true") return defaultOutput;
  if (typeof output === "string" && output.length > 0) return output;
  return undefined;
}

export function resolveSingleOutputPath(
  output: string | boolean | undefined,
  runtimeCwd: string,
  requestedCwd?: string,
  relativeBaseDir?: string,
): string | undefined {
  if (typeof output !== "string" || !output || output === "false" || output === "true")
    return undefined;
  if (path.isAbsolute(output)) return output;
  if (relativeBaseDir) return path.resolve(relativeBaseDir, output);
  const baseCwd = requestedCwd
    ? path.isAbsolute(requestedCwd)
      ? requestedCwd
      : path.resolve(runtimeCwd, requestedCwd)
    : runtimeCwd;
  return path.resolve(baseCwd, output);
}

function formatOutputPathInstruction(outputPath: string): string {
  return [
    `${SINGLE_OUTPUT_INSTRUCTION_PREFIX} ${outputPath}`,
    "This path is authoritative for this run.",
    "Ignore any other output filename or output path mentioned elsewhere, including output destinations in the base agent prompt, system prompt, or task instructions.",
  ].join("\n");
}

export function injectSingleOutputInstruction(
  task: string,
  outputPath: string | undefined,
): string {
  if (!outputPath) return task;
  return `${task}\n\n---\n**Output:**\n${formatOutputPathInstruction(outputPath)}`;
}

export function injectOutputPathSystemPrompt(
  systemPrompt: string,
  outputPath: string | undefined,
): string {
  if (!outputPath) return systemPrompt;
  const instruction = `Runtime output path override:\n${formatOutputPathInstruction(outputPath)}`;
  return systemPrompt ? `${systemPrompt}\n\n${instruction}` : instruction;
}

function countLines(text: string): number {
  if (!text) return 0;
  const newlineMatches = text.match(/\r\n|\r|\n/g);
  return (newlineMatches?.length ?? 0) + (/[\r\n]$/.test(text) ? 0 : 1);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

export function formatSavedOutputReference(
  savedPath: string,
  fullOutput: string,
): SavedOutputReference {
  const absolutePath = path.resolve(savedPath);
  const bytes = Buffer.byteLength(fullOutput, "utf-8");
  const lines = countLines(fullOutput);
  return {
    path: absolutePath,
    bytes,
    lines,
    message: `Output saved to: ${absolutePath} (${formatByteSize(bytes)}, ${lines} ${lines === 1 ? "line" : "lines"}). Read this file if needed.`,
  };
}

export function validateFileOnlyOutputMode(
  outputMode: OutputMode | undefined,
  outputPath: string | undefined,
  context: string,
): string | undefined {
  if (outputMode === "file-only" && !outputPath) {
    return `${context} sets outputMode: "file-only" but does not configure an output file. Set output to a path or use outputMode: "inline".`;
  }
  return undefined;
}

function errorCode(error: unknown): string | undefined {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}

// The path survives creation or replacement. The file identity also catches
// hard links. Resolve the nearest existing parent for new output trees.
export function outputTargetKeys(outputPath: string): string[] {
  let current = outputPath;
  const suffix: string[] = [];
  for (;;) {
    let real;
    try {
      real = fs.realpathSync.native(current);
    } catch (error) {
      const parent = path.dirname(current);
      const code = errorCode(error);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) throw error;
      // A dangling symlink could redirect a write to another reserved target.
      if (code === "ENOENT" && fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
        throw error;
      suffix.unshift(path.basename(current));
      current = parent;
      continue;
    }
    const target = path.join(real, ...suffix);
    // Missing leaves have no inode. Fold spelling on platforms whose default
    // filesystems treat case variants as the same name.
    const foldCase = process.platform === "darwin" || process.platform === "win32";
    const keys = [`path:${foldCase ? target.normalize().toLowerCase() : target}`];
    if (!suffix.length) {
      const stat = fs.statSync(real, { bigint: true });
      keys.push(`file:${stat.dev}:${stat.ino}`);
    }
    return keys;
  }
}

// Keep only a digest across the attempt, even for large pre-existing reports.
function outputDigest(outputPath: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(outputPath, "r");
  try {
    let count;
    while ((count = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

export function captureSingleOutputSnapshot(
  outputPath: string | undefined,
): SingleOutputSnapshot | undefined {
  if (!outputPath) return undefined;
  let stat;
  try {
    stat = fs.statSync(outputPath);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${outputPath}`);
    return {
      exists: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      digest: outputDigest(outputPath),
    };
  } catch (error) {
    if (!stat && errorCode(error) === "ENOENT") return { exists: false };
    return {
      error: `Failed to inspect output file before run: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function persistSingleOutput(
  outputPath: string,
  fullOutput: string,
  exists: boolean,
): { savedPath?: string; error?: string } {
  try {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, fullOutput, { flag: exists ? "w" : "wx" });
    return { savedPath: outputPath };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function resolveSingleOutput(
  outputPath: string | undefined,
  fallbackOutput: string,
  beforeRun: SingleOutputSnapshot | undefined,
): { fullOutput: string; savedPath?: string; saveError?: string } {
  if (!outputPath) return { fullOutput: fallbackOutput };

  if (!beforeRun || "error" in beforeRun) {
    return {
      fullOutput: fallbackOutput,
      saveError: beforeRun?.error ?? "Missing output snapshot.",
    };
  }

  let stat;
  try {
    stat = fs.statSync(outputPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return {
        fullOutput: fallbackOutput,
        saveError: `Failed to inspect output file: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (stat) {
    try {
      if (!stat.isFile()) throw new Error(`Not a regular file: ${outputPath}`);
      if (
        !beforeRun.exists ||
        stat.mtimeMs !== beforeRun.mtimeMs ||
        stat.size !== beforeRun.size ||
        outputDigest(outputPath) !== beforeRun.digest
      ) {
        return { fullOutput: fs.readFileSync(outputPath, "utf-8"), savedPath: outputPath };
      }
    } catch (error) {
      return {
        fullOutput: fallbackOutput,
        saveError: `Failed to read changed output file: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const save = persistSingleOutput(outputPath, fallbackOutput, Boolean(stat));
  if (save.savedPath) return { fullOutput: fallbackOutput, savedPath: save.savedPath };
  return { fullOutput: fallbackOutput, saveError: save.error };
}

type FinalizeSingleOutputInput = ReturnType<typeof resolveSingleOutput> & {
  truncatedOutput?: string;
  outputPath?: string;
  outputMode?: OutputMode;
  exitCode: number;
  outputReference?: SavedOutputReference;
};

type FinalizedSingleOutput = Pick<
  FinalizeSingleOutputInput,
  "savedPath" | "outputReference" | "saveError"
> & { displayOutput: string };

export function finalizeSingleOutput(params: FinalizeSingleOutputInput): FinalizedSingleOutput {
  let displayOutput = params.truncatedOutput || params.fullOutput;
  const savedPath = params.savedPath;
  if (savedPath && params.exitCode === 0) {
    const outputReference =
      params.outputReference ?? formatSavedOutputReference(savedPath, params.fullOutput);
    if (params.outputMode === "file-only") {
      return {
        displayOutput: outputReference.message,
        savedPath,
        outputReference,
      };
    }
    const absoluteSavedPath = path.resolve(savedPath);
    if (!displayOutput.includes(`Output saved to: ${absoluteSavedPath}`)) {
      displayOutput += `\n\n${outputReference.message}`;
    }
    return { displayOutput, savedPath, outputReference };
  }
  if (params.exitCode === 0 && params.saveError && params.outputPath) {
    displayOutput += `\n\nOutput file error: ${params.outputPath}\n${params.saveError}`;
    return { displayOutput, saveError: params.saveError };
  }
  return { displayOutput };
}
