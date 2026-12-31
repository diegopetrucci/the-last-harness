import { relativeFile } from "./ci-timing-reporter.mjs";

// Keep the existing dot/TAP stream intact, including TAP captured for validation.
export function liveReporterArgs(primaryDestination = "stdout") {
  return [
    `--test-reporter=${import.meta.url}`,
    `--test-reporter-destination=${primaryDestination}`,
    "--test-reporter-destination=stderr",
  ];
}

export default async function* liveReporter(source) {
  // test:complete arrives even if an earlier file is still blocking ordered output.
  for await (const { type, data } of source) {
    if (type !== "test:complete" || data.details?.passed !== false || data.todo || data.skip)
      continue;
    if (data.details.error?.failureType === "subtestsFailed") continue;

    const file = relativeFile(data.entryFile ?? data.file, process.cwd());
    const name = JSON.stringify(String(data.name).slice(0, 240));
    const elapsed = (performance.now() / 1000).toFixed(2);
    // Only offer a command for paths accepted by test:focus. Never interpolate a test name.
    const focusable =
      /^(?:tests\/[\w./-]+\.test\.mjs|extensions\/subagents\/test\/(?:unit|integration|e2e)\/[\w.-]+\.test\.ts)$/u.test(
        file,
      );
    const command = focusable ? `\n  npm run test:focus -- ${file}` : "";
    yield `\n[tlh] FAIL +${elapsed}s ${JSON.stringify(file || "unknown file")} ${name}${command}\n`;
  }
}
