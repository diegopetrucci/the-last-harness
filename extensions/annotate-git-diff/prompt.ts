import type { DiffReviewComment, ReviewFile, ReviewSubmitPayload } from "./types.js";

function formatScopeLabel(comment: DiffReviewComment): string {
  switch (comment.scope) {
    case "branch":
      return "branch diff";
    case "commits":
      return comment.commitKind === "working-tree"
        ? "working tree changes"
        : comment.commitShort
          ? `commit ${comment.commitShort}`
          : "commit";
    default:
      return "all files";
  }
}

export function reviewDisplayPath(file: ReviewFile): string {
  return file.gitDiff?.displayPath ?? file.path;
}

function formatLocation(comment: DiffReviewComment, filePath: string): string {
  const scopePrefix = `[${formatScopeLabel(comment)}] `;

  if (comment.side === "file" || comment.startLine == null) {
    return `${scopePrefix}${filePath}`;
  }

  const range =
    comment.endLine != null && comment.endLine !== comment.startLine
      ? `${comment.startLine}-${comment.endLine}`
      : `${comment.startLine}`;

  if (comment.scope === "all") {
    return `${scopePrefix}${filePath}:${range}`;
  }

  const suffix = comment.side === "original" ? " (old)" : " (new)";
  return `${scopePrefix}${filePath}:${range}${suffix}`;
}

export function composeReviewPrompt(
  files: ReviewFile[],
  payload: ReviewSubmitPayload,
  removedPaths?: ReadonlyMap<string, string>,
): string {
  const fileMap = new Map(files.map((file) => [file.id, file]));
  const lines: string[] = [];

  lines.push("Please address the following feedback");
  lines.push("");

  const overallComment = payload.overallComment.trim();
  if (overallComment.length > 0) {
    lines.push(overallComment);
    lines.push("");
  }

  payload.comments.forEach((comment, index) => {
    const file = fileMap.get(comment.fileId);
    const removed =
      !file && comment.scope !== "commits" ? removedPaths?.get(comment.fileId) : undefined;
    const path = file ? reviewDisplayPath(file) : (removed ?? "(unknown file)");
    const suffix = removed === undefined ? "" : " [no longer in review]";
    lines.push(`${index + 1}. ${formatLocation(comment, path)}${suffix}`);
    lines.push(`   ${comment.body.trim()}`);
    lines.push("");
  });

  return lines.join("\n").trim();
}
