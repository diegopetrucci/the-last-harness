#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir as systemTmpDir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { listChangedFiles } from "./validate-changed.mjs";

const VALID_MODES = new Set(["build", "build-changed", "check", "typecheck"]);
const VALID_TARGET_IDS = new Set(["scripts", "extensions", "subagents"]);

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(__dirname, "..");

function resolveOverridePath(value, fallback) {
  return value ? resolve(value) : fallback;
}

function existingRealpaths(paths) {
  return paths.filter((path) => existsSync(path)).map((path) => realpathSync(path));
}

function resolveConfiguredTargets(repoRoot) {
  const configuredTargetIds = (
    process.env.TLH_RUNTIME_TYPESCRIPT_TARGETS ?? "scripts,extensions,subagents"
  )
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (configuredTargetIds.length === 0) {
    throw new Error(
      "TLH_RUNTIME_TYPESCRIPT_TARGETS must include at least one of: scripts, extensions, subagents.",
    );
  }

  const invalidTargetIds = configuredTargetIds.filter((value) => !VALID_TARGET_IDS.has(value));
  if (invalidTargetIds.length > 0) {
    throw new Error(`Unknown runtime TypeScript target(s): ${invalidTargetIds.join(", ")}`);
  }

  const uniqueTargetIds = [...new Set(configuredTargetIds)];
  return uniqueTargetIds.map((targetId) => {
    if (targetId === "scripts") {
      return {
        id: "scripts",
        label: "scripts/**/*.mts",
        sourceDir: realpathSync(
          resolveOverridePath(
            process.env.TLH_RUNTIME_TYPESCRIPT_SCRIPTS_DIR,
            join(repoRoot, "scripts"),
          ),
        ),
        tsconfigPath: realpathSync(
          resolveOverridePath(
            process.env.TLH_RUNTIME_TYPESCRIPT_SCRIPTS_TSCONFIG ??
              process.env.TLH_RUNTIME_TYPESCRIPT_TSCONFIG,
            join(repoRoot, "tsconfig.runtime-scripts.json"),
          ),
        ),
        sourceExtension: ".mts",
        outputExtension: ".mjs",
      };
    }

    if (targetId === "subagents") {
      return {
        id: "subagents",
        label: "extensions/subagents/src/**/*.ts",
        sourceDir: realpathSync(
          resolveOverridePath(
            process.env.TLH_RUNTIME_TYPESCRIPT_SUBAGENTS_DIR,
            join(repoRoot, "extensions/subagents/src"),
          ),
        ),
        tsconfigPath: realpathSync(
          resolveOverridePath(
            process.env.TLH_RUNTIME_TYPESCRIPT_SUBAGENTS_TSCONFIG,
            join(repoRoot, "tsconfig.runtime-subagents.json"),
          ),
        ),
        sourceExtension: ".ts",
        outputExtension: ".js",
      };
    }

    return {
      id: "extensions",
      label: "extensions/**/*.ts",
      sourceDir: realpathSync(
        resolveOverridePath(
          process.env.TLH_RUNTIME_TYPESCRIPT_EXTENSIONS_DIR,
          join(repoRoot, "extensions"),
        ),
      ),
      tsconfigPath: realpathSync(
        resolveOverridePath(
          process.env.TLH_RUNTIME_TYPESCRIPT_EXTENSIONS_TSCONFIG,
          join(repoRoot, "tsconfig.runtime-extensions.json"),
        ),
      ),
      sourceExtension: ".ts",
      outputExtension: ".js",
      excludedSourceDirs: existingRealpaths([join(repoRoot, "extensions/subagents")]),
    };
  });
}

function normalizeRepoRelativePath(path) {
  return path.replaceAll("\\", "/");
}

function loadGeneratedOutputRegistry(repoRoot) {
  const registryPath = join(repoRoot, ".gitattributes");
  if (!existsSync(registryPath)) {
    throw new Error(
      `Missing generated output registry: ${relativeRepoPath(registryPath, repoRoot)}`,
    );
  }

  return new Set(
    readFileSync(registryPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && line.includes("linguist-generated=true"))
      .map((line) => normalizeRepoRelativePath(line.split(/\s+/)[0])),
  );
}

function stripJsonComments(raw) {
  let result = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        result += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n") {
        result += ch;
      }
      continue;
    }

    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    result += ch;
  }

  return result;
}

function globPatternToRegExp(pattern) {
  const normalized = normalizeRepoRelativePath(pattern);
  let regexSource = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        regexSource += "(?:.*/)?";
        i += 2;
      } else {
        regexSource += ".*";
        i += 1;
      }
      continue;
    }
    if (normalized[i] === "*") {
      regexSource += "[^/]*";
      continue;
    }
    regexSource += normalized[i].replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  regexSource += "$";
  return new RegExp(regexSource);
}

function staticPrefixForPattern(pattern) {
  const normalized = normalizeRepoRelativePath(pattern);
  const wildcardIndex = normalized.indexOf("*");
  if (wildcardIndex === -1) return normalized;
  const beforeWildcard = normalized.slice(0, wildcardIndex).replace(/\/+$/, "");
  return beforeWildcard || ".";
}

function loadMirrorConfigs(repoRoot) {
  const configs = [];

  const oxfmtPath = join(repoRoot, ".oxfmtrc.json");
  if (existsSync(oxfmtPath)) {
    const parsed = JSON.parse(stripJsonComments(readFileSync(oxfmtPath, "utf8")));
    if (!Array.isArray(parsed?.ignorePatterns)) {
      throw new Error(".oxfmtrc.json must declare an ignorePatterns array.");
    }
    configs.push({
      configFile: ".oxfmtrc.json",
      section: "ignorePatterns",
      patterns: parsed.ignorePatterns.map((pattern) => normalizeRepoRelativePath(String(pattern))),
    });
  }

  const oxlintPath = join(repoRoot, ".oxlintrc.json");
  if (existsSync(oxlintPath)) {
    const parsed = JSON.parse(stripJsonComments(readFileSync(oxlintPath, "utf8")));
    const generatedOverride = Array.isArray(parsed?.overrides)
      ? parsed.overrides.find(
          (entry) => entry?.rules?.complexity === "off" && Array.isArray(entry.files),
        )
      : undefined;
    if (!generatedOverride) {
      throw new Error(
        '.oxlintrc.json must declare a generated-mirrors override with rules.complexity = "off".',
      );
    }
    configs.push({
      configFile: ".oxlintrc.json",
      section: 'overrides (rules.complexity: "off")',
      patterns: generatedOverride.files.map((pattern) =>
        normalizeRepoRelativePath(String(pattern)),
      ),
    });
  }

  return configs;
}

function loadConfig() {
  const repoRoot = realpathSync(
    resolveOverridePath(process.env.TLH_RUNTIME_TYPESCRIPT_REPO_ROOT, defaultRepoRoot),
  );
  return {
    repoRoot,
    tempParentDir: realpathSync(
      resolveOverridePath(process.env.TLH_RUNTIME_TYPESCRIPT_TMPDIR, systemTmpDir()),
    ),
    targets: resolveConfiguredTargets(repoRoot),
    generatedOutputRegistry: loadGeneratedOutputRegistry(repoRoot),
    mirrorConfigs: loadMirrorConfigs(repoRoot),
  };
}

function usage() {
  console.error("Usage: node scripts/runtime-typescript.mjs <build|build-changed|check|typecheck>");
}

function pathWithinOrEqual(parentPath, childPath) {
  const childRelativePath = relative(parentPath, childPath);
  return (
    childRelativePath === "" ||
    (!childRelativePath.startsWith("..") && !isAbsolute(childRelativePath))
  );
}

function listRuntimeTypescriptSources(dir, sourceExtension, excludedSourceDirs = []) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const entryPath = join(dir, entry.name);
    if (
      excludedSourceDirs.some((excludedSourceDir) =>
        pathWithinOrEqual(excludedSourceDir, entryPath),
      )
    )
      continue;
    if (entry.isDirectory()) {
      files.push(...listRuntimeTypescriptSources(entryPath, sourceExtension, excludedSourceDirs));
      continue;
    }
    if (entry.name.endsWith(sourceExtension) && !entry.name.endsWith(`.d${sourceExtension}`)) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

function runtimeOutputPathForSource(sourcePath, sourceExtension, outputExtension) {
  return `${sourcePath.slice(0, -sourceExtension.length)}${outputExtension}`;
}

function relativeRepoPath(path, repoRoot) {
  return normalizeRepoRelativePath(relative(repoRoot, path));
}

function readGeneratedRuntimeOutput(config, sourcePath, generatedOutputPath) {
  const header = `// Generated from ${relativeRepoPath(sourcePath, config.repoRoot)} by scripts/runtime-typescript.mjs; edit the source, not this file.\n`;
  const content = readFileSync(generatedOutputPath, "utf8");
  if (content.startsWith("#!")) {
    const newlineIndex = content.indexOf("\n");
    if (newlineIndex === -1) return `${content}\n${header}`;
    return `${content.slice(0, newlineIndex + 1)}${header}${content.slice(newlineIndex + 1)}`;
  }
  return `${header}${content}`;
}

function spawnTsc(config, target, args, stdio = "inherit") {
  const tscEntrypoint = require.resolve("typescript/bin/tsc");
  const result = spawnSync(
    process.execPath,
    [tscEntrypoint, "--project", target.tsconfigPath, ...args],
    {
      cwd: config.repoRoot,
      stdio,
    },
  );
  if (result.error) {
    throw result.error;
  }
  return result;
}

function runTsc(config, target, args) {
  return spawnTsc(config, target, args).status ?? 1;
}

function formatPathList(paths) {
  return paths.map((path) => `  - ${path}`).join("\n");
}

function compileTargetToTemp(config, target, extraArgs = []) {
  const tempOutDir = mkdtempSync(
    join(config.tempParentDir, `tlh-runtime-typescript-${target.id}-`),
  );
  const tscStatus = runTsc(config, target, [
    "--rootDir",
    ".",
    "--outDir",
    tempOutDir,
    ...extraArgs,
  ]);
  if (tscStatus !== 0) {
    rmSync(tempOutDir, { recursive: true, force: true });
    return { status: tscStatus };
  }
  return { status: 0, tempOutDir };
}

function generatedOutputPathForSource(config, target, tempOutDir, sourcePath) {
  const outputPath = runtimeOutputPathForSource(
    sourcePath,
    target.sourceExtension,
    target.outputExtension,
  );
  return {
    outputPath,
    generatedOutputPath: join(tempOutDir, relative(config.repoRoot, outputPath)),
    relativeOutputPath: relativeRepoPath(outputPath, config.repoRoot),
  };
}

function sourcePathForRuntimeOutput(repoRoot, target, relativeOutputPath) {
  return join(
    repoRoot,
    relativeOutputPath.slice(0, -target.outputExtension.length) + target.sourceExtension,
  );
}

function listRegisteredTargetOutputs(config, target) {
  const targetRootPrefix = `${relativeRepoPath(target.sourceDir, config.repoRoot)}/`;
  return [...config.generatedOutputRegistry]
    .filter(
      (relativePath) =>
        relativePath.startsWith(targetRootPrefix) && relativePath.endsWith(target.outputExtension),
    )
    .filter(
      (relativePath) =>
        !(target.excludedSourceDirs ?? []).some((excludedSourceDir) =>
          pathWithinOrEqual(excludedSourceDir, join(config.repoRoot, relativePath)),
        ),
    )
    .sort();
}

function inspectMirrorConfigProblems(config, target, expectedOutputPaths) {
  const targetRootPrefix = `${relativeRepoPath(target.sourceDir, config.repoRoot)}/`;
  const excludedSourceDirs = target.excludedSourceDirs ?? [];
  const problems = [];

  for (const mirrorConfig of config.mirrorConfigs) {
    const compiledPatterns = mirrorConfig.patterns.map((pattern) => ({
      pattern,
      regex: globPatternToRegExp(pattern),
    }));
    const missingOutputs = expectedOutputPaths.filter(
      (outputPath) => !compiledPatterns.some(({ regex }) => regex.test(outputPath)),
    );
    const orphanPatterns = compiledPatterns
      .filter(({ pattern }) => {
        if (!pattern.startsWith(targetRootPrefix) || !pattern.endsWith(target.outputExtension)) {
          return false;
        }
        const staticPrefixPath = join(config.repoRoot, staticPrefixForPattern(pattern));
        if (excludedSourceDirs.some((excluded) => pathWithinOrEqual(excluded, staticPrefixPath))) {
          return false;
        }
        return true;
      })
      .filter(({ regex }) => !expectedOutputPaths.some((outputPath) => regex.test(outputPath)))
      .map(({ pattern }) => pattern)
      .sort();

    if (missingOutputs.length > 0 || orphanPatterns.length > 0) {
      problems.push({
        configFile: mirrorConfig.configFile,
        section: mirrorConfig.section,
        missingOutputs,
        orphanPatterns,
      });
    }
  }

  return problems;
}

function inspectGeneratedOutputRegistry(config, target, sources) {
  const registeredOutputs = listRegisteredTargetOutputs(config, target);
  const expectedOutputPaths = sources.map((sourcePath) =>
    relativeRepoPath(
      runtimeOutputPathForSource(sourcePath, target.sourceExtension, target.outputExtension),
      config.repoRoot,
    ),
  );
  const registeredOutputSet = new Set(registeredOutputs);
  const unregisteredOutputs = expectedOutputPaths.filter(
    (outputPath) => !registeredOutputSet.has(outputPath),
  );
  const orphanOutputPaths = registeredOutputs.filter(
    (outputPath) => !existsSync(sourcePathForRuntimeOutput(config.repoRoot, target, outputPath)),
  );
  const shippingOrphanOutputs = orphanOutputPaths.filter((outputPath) =>
    existsSync(join(config.repoRoot, outputPath)),
  );

  return {
    expectedOutputPaths,
    unregisteredOutputs,
    shippingOrphanOutputs,
    staleRegistryEntries: orphanOutputPaths.filter(
      (outputPath) => !shippingOrphanOutputs.includes(outputPath),
    ),
  };
}

function reportRegistryProblems(target, registryProblems, { includeOrphans }) {
  if (
    registryProblems.unregisteredOutputs.length === 0 &&
    (!includeOrphans || registryProblems.shippingOrphanOutputs.length === 0)
  ) {
    return false;
  }

  console.error(`Generated runtime output registry is not in sync for ${target.label}.`);
  if (registryProblems.unregisteredOutputs.length > 0) {
    console.error("\nMissing generated-output registry entries:");
    console.error(formatPathList(registryProblems.unregisteredOutputs));
  }
  if (includeOrphans && registryProblems.shippingOrphanOutputs.length > 0) {
    console.error("\nOrphan generated runtime outputs would still ship:");
    console.error(formatPathList(registryProblems.shippingOrphanOutputs));
  }
  console.error(
    "\nUpdate .gitattributes and run 'npm run build' to reconcile generated runtime outputs.",
  );
  return true;
}

function buildRuntimeOutputs(config, target, sources) {
  const registryProblems = inspectGeneratedOutputRegistry(config, target, sources);
  if (reportRegistryProblems(target, registryProblems, { includeOrphans: false })) {
    return 1;
  }
  const compiledTarget = compileTargetToTemp(config, target);
  if (compiledTarget.status !== 0) {
    return compiledTarget.status;
  }

  try {
    const missingGeneratedOutputs = [];
    for (const sourcePath of sources) {
      const { outputPath, generatedOutputPath, relativeOutputPath } = generatedOutputPathForSource(
        config,
        target,
        compiledTarget.tempOutDir,
        sourcePath,
      );
      if (!existsSync(generatedOutputPath)) {
        missingGeneratedOutputs.push(relativeOutputPath);
        continue;
      }
      const output = Buffer.from(
        readGeneratedRuntimeOutput(config, sourcePath, generatedOutputPath),
      );
      if (existsSync(outputPath) && readFileSync(outputPath).equals(output)) continue;
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, output);
    }

    if (missingGeneratedOutputs.length > 0) {
      console.error(`TypeScript did not emit expected runtime outputs for ${target.label}:`);
      console.error(formatPathList(missingGeneratedOutputs));
      return 1;
    }
    for (const orphanOutputPath of registryProblems.shippingOrphanOutputs) {
      rmSync(join(config.repoRoot, orphanOutputPath), { force: true });
    }
    if (registryProblems.shippingOrphanOutputs.length > 0) {
      console.log(`Removed orphan generated runtime outputs for ${target.label}:`);
      console.log(formatPathList(registryProblems.shippingOrphanOutputs));
    }
    return 0;
  } finally {
    rmSync(compiledTarget.tempOutDir, { recursive: true, force: true });
  }
}

function reportMirrorConfigProblems(mirrorConfigProblems) {
  for (const problem of mirrorConfigProblems) {
    if (problem.missingOutputs.length > 0) {
      console.error(
        `\nMissing generated runtime mirror entries in ${problem.configFile} (${problem.section}):`,
      );
      console.error(formatPathList(problem.missingOutputs));
    }
    if (problem.orphanPatterns.length > 0) {
      console.error(
        `\nOrphan generated runtime mirror entries in ${problem.configFile} (${problem.section}):`,
      );
      console.error(formatPathList(problem.orphanPatterns));
    }
  }
}

function checkFreshRuntimeOutputs(config, target, sources) {
  const registryProblems = inspectGeneratedOutputRegistry(config, target, sources);
  const mirrorConfigProblems = inspectMirrorConfigProblems(
    config,
    target,
    registryProblems.expectedOutputPaths,
  );
  // Freshness only: `typecheck` and `build` own type errors. Syntax errors still fail.
  const compiledTarget = compileTargetToTemp(config, target, ["--noCheck"]);
  if (compiledTarget.status !== 0) {
    return compiledTarget.status;
  }

  try {
    const missingOutputs = [];
    const staleOutputs = [];
    const missingGeneratedOutputs = [];

    for (const sourcePath of sources) {
      const { outputPath, generatedOutputPath, relativeOutputPath } = generatedOutputPathForSource(
        config,
        target,
        compiledTarget.tempOutDir,
        sourcePath,
      );

      if (!existsSync(generatedOutputPath)) {
        missingGeneratedOutputs.push(relativeOutputPath);
        continue;
      }
      if (!existsSync(outputPath)) {
        missingOutputs.push(relativeOutputPath);
        continue;
      }
      if (
        readFileSync(outputPath, "utf8") !==
        readGeneratedRuntimeOutput(config, sourcePath, generatedOutputPath)
      ) {
        staleOutputs.push(relativeOutputPath);
      }
    }

    if (
      registryProblems.unregisteredOutputs.length > 0 ||
      registryProblems.shippingOrphanOutputs.length > 0 ||
      registryProblems.staleRegistryEntries.length > 0 ||
      mirrorConfigProblems.length > 0 ||
      missingGeneratedOutputs.length > 0 ||
      missingOutputs.length > 0 ||
      staleOutputs.length > 0
    ) {
      console.error(`Generated runtime outputs are not fresh for ${target.label}.`);
      if (registryProblems.unregisteredOutputs.length > 0) {
        console.error("\nMissing generated-output registry entries:");
        console.error(formatPathList(registryProblems.unregisteredOutputs));
      }
      if (registryProblems.shippingOrphanOutputs.length > 0) {
        console.error("\nOrphan generated runtime outputs would still ship:");
        console.error(formatPathList(registryProblems.shippingOrphanOutputs));
      }
      if (registryProblems.staleRegistryEntries.length > 0) {
        console.error("\nGenerated-output registry entries with neither source nor output:");
        console.error(formatPathList(registryProblems.staleRegistryEntries));
      }
      if (mirrorConfigProblems.length > 0) {
        reportMirrorConfigProblems(mirrorConfigProblems);
      }
      if (missingGeneratedOutputs.length > 0) {
        console.error("\nTypeScript did not emit expected runtime outputs:");
        console.error(formatPathList(missingGeneratedOutputs));
      }
      if (missingOutputs.length > 0) {
        console.error("\nMissing generated runtime outputs:");
        console.error(formatPathList(missingOutputs));
      }
      if (staleOutputs.length > 0) {
        console.error("\nStale generated runtime outputs:");
        console.error(formatPathList(staleOutputs));
      }
      if (mirrorConfigProblems.length > 0) {
        console.error(
          "\nUpdate .oxfmtrc.json / .oxlintrc.json to match .gitattributes and run 'npm run check:runtime'.",
        );
      } else if (registryProblems.staleRegistryEntries.length > 0) {
        console.error(
          "\nRemove obsolete entries from .gitattributes and run 'npm run check:runtime'.",
        );
      } else {
        console.error("\nRun 'npm run build' to refresh generated runtime outputs.");
      }
      return 1;
    }

    return 0;
  } finally {
    rmSync(compiledTarget.tempOutDir, { recursive: true, force: true });
  }
}

// Let TypeScript resolve the entire input graph, including transitive type
// imports and .js/.mjs specifiers that resolve to .ts/.mts sources.
function includesChange(target, changed) {
  const ts = require("typescript");
  const parsed = ts.getParsedCommandLineOfConfigFile(
    target.tsconfigPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(error) {
        throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
      },
    },
  );
  if (parsed.errors.length || parsed.projectReferences?.length)
    throw new Error(`cannot resolve ${target.id} project`);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  return [...changed].some((path) => program.getSourceFile(path));
}

function changedBuildTargets(config, projects) {
  const full = (reason) => {
    console.log(`[build:changed] Building all targets (${reason}).`);
    return projects;
  };
  try {
    const paths = listChangedFiles({ cwd: config.repoRoot });
    const owners = new Map();
    for (const project of projects) {
      const { target, sources } = project;
      const registry = inspectGeneratedOutputRegistry(config, target, sources);
      if (
        registry.unregisteredOutputs.length ||
        registry.shippingOrphanOutputs.length ||
        registry.staleRegistryEntries.length
      )
        return full("registry drift");
      for (const source of sources) {
        const output = runtimeOutputPathForSource(
          source,
          target.sourceExtension,
          target.outputExtension,
        );
        if (!existsSync(output)) return full("missing generated output");
        owners.set(source, project);
        owners.set(output, project);
      }
    }

    const changed = new Set();
    const selected = new Set();
    for (const path of paths) {
      const absolute = join(config.repoRoot, path);
      if (!existsSync(absolute)) return full(`deleted file: ${path}`);
      const owner = owners.get(absolute);
      if (owner) selected.add(owner);
      else if (!/^(?:tests|extensions\/subagents\/test)\/.*\.[cm]?[jt]s$/u.test(path))
        return full(`unrecognised input: ${path}`);
      changed.add(absolute);
    }
    if (!selected.size) return full("no changed runtime files");
    const affected = projects.filter(
      (project) => selected.has(project) || includesChange(project.target, changed),
    );
    console.log(`[build:changed] Building ${affected.map(({ target }) => target.id).join(", ")}.`);
    return affected;
  } catch (error) {
    return full(error.message);
  }
}

function main() {
  const mode = process.argv[2];
  if (!VALID_MODES.has(mode)) {
    usage();
    return 1;
  }

  if (mode === "build-changed" && process.env.TLH_RUNTIME_TYPESCRIPT_TARGETS !== undefined) {
    console.error("Unset TLH_RUNTIME_TYPESCRIPT_TARGETS before using build:changed.");
    return 1;
  }
  const config = loadConfig();
  const targetsWithSources = config.targets
    .map((target) => ({
      target,
      sources: listRuntimeTypescriptSources(
        target.sourceDir,
        target.sourceExtension,
        target.excludedSourceDirs,
      ),
    }))
    .filter(({ sources }) => sources.length > 0);
  if (targetsWithSources.length === 0) {
    const labels = config.targets.map((target) => target.label).join(", ");
    console.log(`No runtime TypeScript sources found under ${labels}; skipping ${mode}.`);
    return 0;
  }

  if (mode === "typecheck") {
    for (const { target } of targetsWithSources) {
      const status = runTsc(config, target, ["--noEmit"]);
      if (status !== 0) {
        return status;
      }
    }
    return 0;
  }

  if (mode === "build" || mode === "build-changed") {
    const projects =
      mode === "build" ? targetsWithSources : changedBuildTargets(config, targetsWithSources);
    for (const { target, sources } of projects) {
      const status = buildRuntimeOutputs(config, target, sources);
      if (status !== 0) {
        return status;
      }
    }
    return 0;
  }

  let totalSourceCount = 0;
  for (const { target, sources } of targetsWithSources) {
    totalSourceCount += sources.length;
    const status = checkFreshRuntimeOutputs(config, target, sources);
    if (status !== 0) {
      return status;
    }
  }
  console.log(
    `Generated runtime outputs are fresh (${totalSourceCount} files across ${targetsWithSources.length} target${targetsWithSources.length === 1 ? "" : "s"}).`,
  );
  return 0;
}

process.exit(main());
