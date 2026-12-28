/* global window, document, alert, requestAnimationFrame, ResizeObserver, Worker */

let suppressAutoSubmitOnClose = false;

const reviewData = JSON.parse(
  document.getElementById("annotate-git-diff-data").textContent || "{}",
);
const reviewAssetConfig = window.__reviewAssetConfig || {};
if (!Array.isArray(reviewData.files)) reviewData.files = [];
if (!Array.isArray(reviewData.commits)) reviewData.commits = [];

const defaultScope = reviewData.files.some((file) => file.inGitDiff)
  ? "branch"
  : reviewData.commits.length > 0
    ? "commits"
    : "all";

const state = {
  activeFileId: null,
  currentScope: defaultScope,
  selectedCommitSha: reviewData.commits[0]?.sha ?? null,
  commitFilesBySha: {}, // sha -> ReviewFile[]
  commitRequestIds: {}, // sha -> requestId (in-flight)
  commitErrors: {}, // sha -> error message
  reviewDataRequestId: null,
  reviewDataRequestStartedAt: null,
  comments: [],
  overallComment: "",
  hideUnchanged: true,
  wrapLines: true,
  collapsedDirs: {},
  reviewedFiles: {},
  scrollPositions: {},
  sidebarCollapsed: false,
  fileFilter: "",
  fileContents: {},
  fileErrors: {},
  pendingRequestIds: {},
  lastWorkingTreeLoadAt: null,
  localChangesDetected: false,
  lastLocalChangeDetectedAt: null,
  lastLocalChangeObservedAt: null,
  assetInitFailed: false,
};

const sidebarEl = document.getElementById("sidebar");
const sidebarTitleEl = document.getElementById("sidebar-title");
const sidebarSearchInputEl = document.getElementById("sidebar-search-input");
const toggleSidebarButton = document.getElementById("toggle-sidebar-button");
const scopeBranchButton = document.getElementById("scope-branch-button");
const scopeCommitsButton = document.getElementById("scope-commits-button");
const scopeAllButton = document.getElementById("scope-all-button");
const commitPickerEl = document.getElementById("commit-picker");
const commitListEl = document.getElementById("commit-list");
const windowTitleEl = document.getElementById("window-title");
const repoRootEl = document.getElementById("repo-root");
const fileTreeEl = document.getElementById("file-tree");
const summaryEl = document.getElementById("summary");
const currentFileLabelEl = document.getElementById("current-file-label");
const modeHintEl = document.getElementById("mode-hint");
const fileCommentsContainer = document.getElementById("file-comments-container");
const editorContainerEl = document.getElementById("editor-container");
const diffEditorHostEl = document.getElementById("diff-editor-host");
const singleEditorHostEl = document.getElementById("single-editor-host");
const refreshReviewButton = document.getElementById("refresh-review-button");
const submitButton = document.getElementById("submit-button");
const cancelButton = document.getElementById("cancel-button");
const overallCommentButton = document.getElementById("overall-comment-button");
const fileCommentButton = document.getElementById("file-comment-button");
const toggleReviewedButton = document.getElementById("toggle-reviewed-button");
const toggleUnchangedButton = document.getElementById("toggle-unchanged-button");
const toggleWrapButton = document.getElementById("toggle-wrap-button");
const fileStatusBadgeEl = document.getElementById("file-status-badge");
const fileDiffStatsEl = document.getElementById("file-diff-stats");
const editorCoverEl = document.getElementById("editor-cover");
const binaryPreviewEl = document.getElementById("binary-preview");
const assetFailurePanelEl = document.getElementById("asset-failure-panel");
const assetFailureTitleEl = document.getElementById("asset-failure-title");
const assetFailureMessageEl = document.getElementById("asset-failure-message");
const assetFailureDetailEl = document.getElementById("asset-failure-detail");

// Octicon-style inline SVGs used by the GitHub-style sidebar tree.
const OCTICON_CHEVRON_DOWN =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M12.78 6.22a.749.749 0 0 1 0 1.06l-4.25 4.25a.749.749 0 0 1-1.06 0L3.22 7.28a.749.749 0 1 1 1.06-1.06L8 9.939l3.72-3.719a.749.749 0 0 1 1.06 0Z"/></svg>';
const OCTICON_CHEVRON_RIGHT =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z"/></svg>';
const OCTICON_FOLDER =
  '<svg class="gh-dir-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2A1.75 1.75 0 0 0 5 1H1.75Z"/></svg>';
const OCTICON_FILE =
  '<svg class="gh-file-icon" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25V1.75Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5H3.75Zm6.75.5v2.25c0 .138.112.25.25.25h2.25a.25.25 0 0 0 .177-.427L10.927 1.573a.25.25 0 0 0-.427.177Z"/></svg>';

repoRootEl.textContent = reviewData.repoRoot || "";
windowTitleEl.textContent = "Review";

let monacoApi = null;
let diffEditor = null;
let singleEditor = null;
let originalModel = null;
let modifiedModel = null;
let singleModel = null;
let editorMountId = 0;
let pendingDiffReveal = null;
let originalDecorations = [];
let modifiedDecorations = [];
let singleDecorations = [];
let activeViewZones = [];
let editorResizeObserver = null;
let requestSequence = 0;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatAssetErrorDetail(error) {
  if (error == null) return "";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.stack || error.message;
  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return String(error);
  }
}

function showAssetFailure(title, message, detail = "") {
  state.assetInitFailed = true;
  if (editorContainerEl) {
    editorContainerEl.dataset.assetFailure = "true";
  }
  if (assetFailurePanelEl) {
    assetFailurePanelEl.setAttribute("aria-hidden", "false");
  }
  if (assetFailureTitleEl) {
    assetFailureTitleEl.textContent = title;
  }
  if (assetFailureMessageEl) {
    assetFailureMessageEl.textContent = message;
  }
  if (assetFailureDetailEl) {
    const detailText = String(detail || "").trim();
    assetFailureDetailEl.textContent = detailText;
    assetFailureDetailEl.hidden = detailText.length === 0;
  }
  hideBinaryPreview();
  modeHintEl.textContent = message;
  overallCommentButton.disabled = true;
  fileCommentButton.disabled = true;
  toggleReviewedButton.disabled = true;
  toggleWrapButton.disabled = true;
  toggleUnchangedButton.style.display = "none";
  submitButton.disabled = true;
}

function clearAssetFailure() {
  state.assetInitFailed = false;
  if (editorContainerEl) {
    editorContainerEl.dataset.assetFailure = "false";
  }
  if (assetFailurePanelEl) {
    assetFailurePanelEl.setAttribute("aria-hidden", "true");
  }
  if (assetFailureDetailEl) {
    assetFailureDetailEl.textContent = "";
    assetFailureDetailEl.hidden = true;
  }
}

function inferLanguage(path) {
  if (!path) return "plaintext";
  const lower = path.toLowerCase();
  const fileName = lower.split(/[\\/]/).pop() || lower;

  if (fileName === "dockerfile" || fileName === "containerfile") return "dockerfile";

  const extensionLanguagePairs = [
    [[".ts", ".tsx", ".mts", ".cts"], "typescript"],
    [[".js", ".jsx", ".mjs", ".cjs"], "javascript"],
    [[".json", ".jsonc", ".json5"], "json"],
    [[".md"], "markdown"],
    [[".mdx"], "mdx"],
    [[".css"], "css"],
    [[".scss", ".sass"], "scss"],
    [[".less"], "less"],
    [[".html", ".htm", ".vue", ".svelte"], "html"],
    [[".xml", ".xhtml", ".svg"], "xml"],
    [[".sh", ".bash", ".zsh", ".fish", ".env"], "shell"],
    [[".ps1", ".psm1", ".psd1"], "powershell"],
    [[".bat", ".cmd"], "bat"],
    [[".yml", ".yaml"], "yaml"],
    [[".rs"], "rust"],
    [[".java"], "java"],
    [[".kt", ".kts"], "kotlin"],
    [[".swift"], "swift"],
    [[".m", ".mm"], "objective-c"],
    [[".py", ".pyw"], "python"],
    [[".go"], "go"],
    [[".c"], "c"],
    [[".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx"], "cpp"],
    [[".cs"], "csharp"],
    [[".php"], "php"],
    [[".rb"], "ruby"],
    [[".sql"], "sql"],
    [[".mysql"], "mysql"],
    [[".pgsql"], "pgsql"],
    [[".graphql", ".gql"], "graphql"],
    [[".dart"], "dart"],
    [[".lua"], "lua"],
    [[".r"], "r"],
    [[".pl", ".pm"], "perl"],
    [[".scala", ".sc"], "scala"],
    [[".clj", ".cljs", ".cljc"], "clojure"],
    [[".ex", ".exs"], "elixir"],
    [[".fs", ".fsx", ".fsi"], "fsharp"],
    [[".vb"], "vb"],
    [[".tf", ".tfvars", ".hcl"], "hcl"],
    [[".proto"], "protobuf"],
    [[".sol"], "solidity"],
    [[".wgsl"], "wgsl"],
  ];

  for (const [extensions, language] of extensionLanguagePairs) {
    if (extensions.some((extension) => lower.endsWith(extension))) return language;
  }
  return "plaintext";
}

function scopeHint(scope) {
  if (state.localChangesDetected) {
    return "Local file changes detected. Click Refresh changes to reload the diff when you are ready.";
  }
  const baseRefLabel = reviewData.branchBaseRef || "the selected base";
  switch (scope) {
    case "branch":
      return `Review current branch changes against ${baseRefLabel}. This view can include uncommitted working tree edits. Hover or click line numbers in the gutter to add an inline comment.`;
    case "commits": {
      const info = reviewNavigation.selectedCommitInfo();
      if (!info) return "Pick a branch commit from the list to review its diff.";
      if (info.kind === "working-tree") {
        return reviewNavigation.hasRepositoryHead()
          ? "Review uncommitted working tree changes against HEAD. Use Refresh changes when local edits are detected."
          : "Review uncommitted working tree changes against the empty tree in this new repository. Use Refresh changes when local edits are detected.";
      }
      return `Review commit ${info.shortSha} — ${info.subject}`;
    }
    default:
      return "Review repository file snapshots across tracked and untracked files. Unchanged files open as single-file snapshots; changed files remain available in the Branch and Commits scopes for diff-based comments.";
  }
}

function currentModeHint() {
  const file = reviewNavigation.activeFile();
  if (!file) return scopeHint(state.currentScope);
  if (file.kind === "image") {
    return state.currentScope === "all"
      ? "Review the current image snapshot. File-level comments are supported; inline line comments are unavailable for image previews."
      : "Review image changes side by side. File-level comments are supported; inline line comments are unavailable for image previews.";
  }
  if (file.kind === "binary") {
    return "Binary files show side existence instead of a text diff. File-level comments are supported; inline line comments are unavailable.";
  }
  return scopeHint(state.currentScope);
}

function isFileReviewed(fileId) {
  return state.reviewedFiles[fileId] === true;
}

function annotateCommentWithCommit(comment) {
  if (comment.scope !== "commits") return comment;
  const info = reviewNavigation.selectedCommitInfo();
  if (!info) return comment;
  return { ...comment, commitSha: info.sha, commitShort: info.shortSha, commitKind: info.kind };
}

function getScopeComparison(file, scope = state.currentScope) {
  if (!file) return null;
  if (scope === "branch" || scope === "commits") return file.gitDiff;
  return null;
}

function activeComparison() {
  return getScopeComparison(reviewNavigation.activeFile(), state.currentScope);
}

function isAddedOnlyComparison(comparison) {
  return comparison != null && comparison.status === "added";
}

function activeFileIsAddedOnly() {
  return isAddedOnlyComparison(activeComparison());
}

function activeFileShowsDiff() {
  const file = reviewNavigation.activeFile();
  if (file == null || file.kind !== "text") return false;
  const comparison = activeComparison();
  if (comparison == null) return false;
  if (isAddedOnlyComparison(comparison)) return false;
  return true;
}

function activeFileUsesSingleEditor() {
  const file = reviewNavigation.activeFile();
  return file != null && file.kind === "text" && activeFileIsAddedOnly();
}

function setTextEditorMode(mode) {
  if (!editorContainerEl) return;
  editorContainerEl.dataset.textEditorMode = mode;
}

function activeFileUsesBinaryPreview() {
  const file = reviewNavigation.activeFile();
  return file != null && file.kind !== "text";
}

function fileKindBadgeMarkup(file) {
  if (!file || file.kind === "text") return "";
  const label = file.kind === "image" ? "IMG" : "BIN";
  return `<span class="gh-kind-badge">${label}</span>`;
}

function hideBinaryPreview() {
  if (!editorContainerEl || !binaryPreviewEl) return;
  editorContainerEl.dataset.previewActive = "false";
  binaryPreviewEl.dataset.active = "false";
  binaryPreviewEl.innerHTML = "";
}

function previewSideLabel(file, side) {
  if (state.currentScope === "commits") {
    return reviewNavigation.selectedCommitKind() === "working-tree"
      ? side === "original"
        ? reviewNavigation.workingTreeOriginalLabel()
        : "Working tree"
      : side === "original"
        ? "Parent"
        : "Commit";
  }
  if (state.currentScope === "branch") {
    if (side === "original")
      return reviewData.branchBaseRef ? `Base (${reviewData.branchBaseRef})` : "Base";
    return file.hasWorkingTreeFile ? "Working tree" : "HEAD";
  }
  return "Snapshot";
}

function renderBinaryPreview(file, contents) {
  if (!editorContainerEl || !binaryPreviewEl) return;
  editorContainerEl.dataset.previewActive = "true";
  binaryPreviewEl.dataset.active = "true";
  const requestState = getRequestState(file.id, state.currentScope);
  if (requestState.error) {
    binaryPreviewEl.innerHTML = `<div class="binary-preview-note">Failed to load ${escapeHtml(getScopeDisplayPath(file, state.currentScope))}<br><br>${escapeHtml(requestState.error)}</div>`;
    return;
  }
  if (requestState.requestId != null && requestState.contents == null) {
    binaryPreviewEl.innerHTML = `<div class="binary-preview-note">Loading preview for ${escapeHtml(getScopeDisplayPath(file, state.currentScope))}...</div>`;
    return;
  }

  const showComparison = state.currentScope !== "all";
  const cards = [];
  const pushCard = (label, exists, previewUrl) => {
    const body = exists
      ? file.kind === "image" && previewUrl
        ? `<img class="binary-preview-image" src="${previewUrl}" alt="${escapeHtml(label)} preview">`
        : `<div class="binary-preview-empty">Binary file present</div>`
      : `<div class="binary-preview-empty">Not present in this side</div>`;
    cards.push(`
			<div class="binary-preview-card">
				<div class="binary-preview-card-header">
					<span>${escapeHtml(label)}</span>
					<span>${exists ? "present" : "absent"}</span>
				</div>
				<div class="binary-preview-card-body">${body}</div>
			</div>
		`);
  };

  if (showComparison) {
    pushCard(
      previewSideLabel(file, "original"),
      contents.originalExists,
      contents.originalPreviewUrl,
    );
    pushCard(
      previewSideLabel(file, "modified"),
      contents.modifiedExists,
      contents.modifiedPreviewUrl,
    );
  } else {
    pushCard(
      previewSideLabel(file, "modified"),
      contents.modifiedExists,
      contents.modifiedPreviewUrl,
    );
  }

  const note =
    file.kind === "image"
      ? "Image files are rendered directly in the review pane."
      : "Binary files do not have a text diff here. The review pane shows whether each side exists.";
  binaryPreviewEl.innerHTML = `<div class="binary-preview-grid">${cards.join("")}</div><div class="binary-preview-note">${escapeHtml(note)}</div>`;
}

function getScopeFilePath(file) {
  const comparison = getScopeComparison(file, state.currentScope);
  return comparison?.newPath || comparison?.oldPath || file?.path || "";
}

function getScopeDisplayPath(file, scope = state.currentScope) {
  const comparison = getScopeComparison(file, scope);
  return comparison?.displayPath || file?.path || "";
}

function getActiveStatus(file) {
  const comparison = getScopeComparison(file, state.currentScope);
  return comparison?.status ?? file?.worktreeStatus ?? null;
}

function cacheKey(scope, fileId, commitSha = null) {
  if (scope === "commits") {
    return `commits:${commitSha ?? state.selectedCommitSha ?? ""}:${fileId}`;
  }
  return `${scope}:${fileId}`;
}

function scrollKey(scope, fileId, commitSha = null) {
  if (scope === "commits") {
    return `commits:${commitSha ?? state.selectedCommitSha ?? ""}:${fileId}`;
  }
  return `${scope}:${fileId}`;
}

function saveCurrentScrollPosition() {
  if (!diffEditor || !state.activeFileId) return;
  const originalEditor = diffEditor.getOriginalEditor();
  const modifiedEditor = diffEditor.getModifiedEditor();
  state.scrollPositions[scrollKey(state.currentScope, state.activeFileId)] = {
    originalTop: originalEditor.getScrollTop(),
    originalLeft: originalEditor.getScrollLeft(),
    modifiedTop: modifiedEditor.getScrollTop(),
    modifiedLeft: modifiedEditor.getScrollLeft(),
  };
}

function restoreFileScrollPosition() {
  if (!diffEditor || !state.activeFileId) return;
  const scrollState = state.scrollPositions[scrollKey(state.currentScope, state.activeFileId)];
  if (!scrollState) return;
  const originalEditor = diffEditor.getOriginalEditor();
  const modifiedEditor = diffEditor.getModifiedEditor();
  originalEditor.setScrollTop(scrollState.originalTop);
  originalEditor.setScrollLeft(scrollState.originalLeft);
  modifiedEditor.setScrollTop(scrollState.modifiedTop);
  modifiedEditor.setScrollLeft(scrollState.modifiedLeft);
}

function captureScrollState() {
  if (!diffEditor) return null;
  const originalEditor = diffEditor.getOriginalEditor();
  const modifiedEditor = diffEditor.getModifiedEditor();
  return {
    originalTop: originalEditor.getScrollTop(),
    originalLeft: originalEditor.getScrollLeft(),
    modifiedTop: modifiedEditor.getScrollTop(),
    modifiedLeft: modifiedEditor.getScrollLeft(),
  };
}

function restoreScrollState(scrollState) {
  if (!diffEditor || !scrollState) return;
  const originalEditor = diffEditor.getOriginalEditor();
  const modifiedEditor = diffEditor.getModifiedEditor();
  originalEditor.setScrollTop(scrollState.originalTop);
  originalEditor.setScrollLeft(scrollState.originalLeft);
  modifiedEditor.setScrollTop(scrollState.modifiedTop);
  modifiedEditor.setScrollLeft(scrollState.modifiedLeft);
}

function getRequestState(fileId, scope = state.currentScope, commitSha = null) {
  const key = cacheKey(scope, fileId, commitSha);
  return {
    contents: state.fileContents[key],
    error: state.fileErrors[key],
    requestId: state.pendingRequestIds[key],
  };
}

function ensureFileLoaded(fileId, scope = state.currentScope, commitSha = null, options = {}) {
  if (!fileId) return;
  const forceRefresh = options.forceRefresh === true;
  const resolvedCommitSha =
    scope === "commits" ? (commitSha ?? state.selectedCommitSha ?? null) : null;
  const key = cacheKey(scope, fileId, resolvedCommitSha);
  if (!forceRefresh) {
    if (state.fileContents[key] != null) return;
    if (state.fileErrors[key] != null) return;
    if (state.pendingRequestIds[key] != null) return;
  }

  const requestId = `request:${Date.now()}:${++requestSequence}`;
  state.pendingRequestIds[key] = requestId;
  reviewNavigation.renderTree();
  if (window.glimpse?.send) {
    const payload = { type: "request-file", requestId, fileId, scope };
    if (scope === "commits" && resolvedCommitSha) {
      payload.commitSha = resolvedCommitSha;
    }
    window.glimpse.send(payload);
  }
}

function ensureCommitFilesLoaded(sha, options = {}) {
  if (!sha) return;
  const forceRefresh = options.forceRefresh === true;
  if (!forceRefresh) {
    if (state.commitFilesBySha[sha] != null) return;
    if (state.commitErrors[sha] != null) return;
  }
  if (state.commitRequestIds[sha] != null) return;

  if (forceRefresh) {
    delete state.commitErrors[sha];
  }
  const requestId = `commit-request:${Date.now()}:${++requestSequence}`;
  state.commitRequestIds[sha] = requestId;
  if (window.glimpse?.send) {
    window.glimpse.send({ type: "request-commit", requestId, sha });
  }
  reviewNavigation.renderCommitList();
}

function clearFileRequestStateByPrefixes(prefixes) {
  const matchesPrefix = (key) => prefixes.some((prefix) => key.startsWith(prefix));
  for (const key of Object.keys(state.fileContents)) {
    if (matchesPrefix(key)) delete state.fileContents[key];
  }
  for (const key of Object.keys(state.fileErrors)) {
    if (matchesPrefix(key)) delete state.fileErrors[key];
  }
  for (const key of Object.keys(state.pendingRequestIds)) {
    if (matchesPrefix(key)) delete state.pendingRequestIds[key];
  }
}

function clearRefreshableFileState() {
  const prefixes = ["branch:", "all:"];
  for (const commit of reviewData.commits) {
    if (commit.kind === "working-tree") {
      prefixes.push(`commits:${commit.sha}:`);
    }
  }
  clearFileRequestStateByPrefixes(prefixes);
}

function requestLatestReviewData() {
  if (!window.glimpse?.send) return;
  if (state.reviewDataRequestId != null) return;
  const requestStartedAt = Date.now();
  const requestId = `review-data-request:${requestStartedAt}:${++requestSequence}`;
  state.reviewDataRequestId = requestId;
  state.reviewDataRequestStartedAt = requestStartedAt;
  reviewNavigation.updateReviewRefreshButton();
  window.glimpse.send({ type: "request-review-data", requestId });
}

function refreshReviewData() {
  requestLatestReviewData();
}

function updateToggleButtons() {
  const file = reviewNavigation.activeFile();
  const reviewed = file ? isFileReviewed(file.id) : false;
  const usesBinaryPreview = activeFileUsesBinaryPreview();
  toggleReviewedButton.dataset.active = reviewed ? "true" : "false";
  toggleReviewedButton.title = reviewed ? "Viewed (click to unmark)" : "Mark this file as viewed";
  if (state.assetInitFailed) {
    overallCommentButton.disabled = true;
    toggleReviewedButton.disabled = true;
    fileCommentButton.disabled = true;
    toggleWrapButton.disabled = true;
    toggleUnchangedButton.style.display = "none";
    reviewNavigation.updateScopeButtons();
    reviewNavigation.updateReviewRefreshButton();
    submitButton.disabled = true;
    updateFileHeaderMeta(file);
    return;
  }
  overallCommentButton.disabled = false;
  toggleReviewedButton.disabled = !file;
  fileCommentButton.disabled = !file;
  toggleWrapButton.dataset.active = !usesBinaryPreview && state.wrapLines ? "true" : "false";
  toggleWrapButton.disabled = !file || usesBinaryPreview;
  toggleWrapButton.title = usesBinaryPreview
    ? "Wrap is unavailable for binary previews"
    : `Wrap long lines (${state.wrapLines ? "on" : "off"})`;
  toggleUnchangedButton.dataset.active = state.hideUnchanged ? "true" : "false";
  toggleUnchangedButton.title = state.hideUnchanged
    ? "Showing changed areas only — click to show full file"
    : "Show changed areas only";
  toggleUnchangedButton.style.display =
    !usesBinaryPreview && activeFileShowsDiff() ? "inline-flex" : "none";
  reviewNavigation.updateScopeButtons();
  reviewNavigation.updateReviewRefreshButton();
  modeHintEl.textContent = currentModeHint();
  submitButton.disabled = false;
  updateFileHeaderMeta(file);
}

function applyEditorOptions() {
  const addedOnly = activeFileIsAddedOnly();
  const showDiff = activeFileShowsDiff();
  const wrapMode = state.wrapLines ? "on" : "off";
  editorContainerEl.dataset.addedOnly = addedOnly ? "true" : "false";
  if (singleEditor) {
    singleEditor.updateOptions({
      wordWrap: wrapMode,
      wordWrapOverride1: wrapMode,
      wordWrapOverride2: wrapMode,
    });
  }
  if (!diffEditor) return;
  // Why both `wordWrap` and `wordWrapOverride1/2`:
  // Monaco's diff editor internally applies `wordWrapOverride1` (and sometimes
  // `wordWrapOverride2`) on the original/modified sides to enforce diff-specific
  // behavior. Those overrides take precedence over `wordWrap`, so setting only
  // `wordWrap` on each side leaves the effective wrapping column out of sync
  // (original keeps wrap off, modified honors wrap on -> asymmetric rendering).
  // Setting both overrides to the same value forces the effective wrap to match.
  diffEditor.updateOptions({
    renderSideBySide: showDiff,
    diffWordWrap: "inherit",
    hideUnchangedRegions: {
      enabled: showDiff && state.hideUnchanged,
      contextLineCount: 4,
      minimumLineCount: 2,
      revealLineCount: 12,
    },
  });
  // For added-only files, hide the original editor's line numbers so the inline diff
  // gutter doesn't paint a redundant two-column layout alongside the modified numbers.
  diffEditor.getOriginalEditor().updateOptions({
    wordWrap: wrapMode,
    wordWrapOverride1: wrapMode,
    wordWrapOverride2: wrapMode,
    lineNumbers: addedOnly ? "off" : "on",
  });
  diffEditor.getModifiedEditor().updateOptions({
    wordWrap: wrapMode,
    wordWrapOverride1: wrapMode,
    wordWrapOverride2: wrapMode,
  });
}

let activePopover = null;

function closeActivePopover() {
  if (!activePopover) return;
  activePopover.dispose();
  activePopover = null;
}

function showTextPopover(trigger, options) {
  if (activePopover && activePopover.trigger === trigger) {
    closeActivePopover();
    return;
  }
  closeActivePopover();

  const popover = document.createElement("div");
  popover.className = "review-popover";
  popover.innerHTML = `
    <div class="mb-1 text-[13px] font-semibold text-review-text">${escapeHtml(options.title)}</div>
    <div class="mb-2 text-[11px] text-review-muted">${escapeHtml(options.description)}</div>
    <textarea id="review-popover-text" class="scrollbar-thin w-full resize-y rounded-md border border-review-border bg-[#010409] px-2.5 py-1.5 text-[13px] text-review-text outline-none focus:border-review-accent focus:ring-1 focus:ring-review-accent" placeholder="${escapeHtml(options.placeholder ?? "")}">${escapeHtml(options.initialValue ?? "")}</textarea>
    <div class="mt-2 flex items-center justify-between gap-2">
      <div role="status" class="text-[10px] text-review-subtle">Ctrl/⌘ + Enter to save · Esc to cancel</div>
      <div class="flex gap-2">
        <button id="review-popover-cancel" class="cursor-pointer rounded-md border border-review-border bg-review-panel px-3 py-1 text-[12px] font-medium text-review-text hover:bg-review-panel-hover">Cancel</button>
        <button id="review-popover-save" class="cursor-pointer rounded-md border border-white/10 bg-review-success-emphasis px-3 py-1 text-[12px] font-medium text-white hover:bg-review-success">${escapeHtml(options.saveLabel ?? "Save")}</button>
      </div>
    </div>
  `;
  document.body.appendChild(popover);

  // Position anchored to trigger button, preferring below-right alignment.
  const rect = trigger.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const viewportW = document.documentElement.clientWidth;
  const margin = 8;
  const gap = 6;
  const top = rect.bottom + gap;
  let left = rect.right - popRect.width;
  if (left < margin) left = margin;
  if (left + popRect.width > viewportW - margin) left = viewportW - margin - popRect.width;
  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
  popover.dataset.arrow = rect.right - left > popRect.width / 2 ? "right" : "left";

  const textarea = popover.querySelector("#review-popover-text");
  const save = () => {
    options.apply(state, textarea.value.trim());
    options.render();
    closePopover();
  };
  const closePopover = () => {
    popover.remove();
    document.removeEventListener("mousedown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    if (activePopover && activePopover.element === popover) activePopover = null;
  };
  const onOutside = (event) => {
    if (popover.contains(event.target) || trigger.contains(event.target)) return;
    // Let Submit inspect the pending edit before its click handler runs.
    if (submitButton.contains(event.target)) return;
    closePopover();
  };
  const onKey = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closePopover();
      trigger.focus?.();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      save();
    }
  };
  popover.querySelector("#review-popover-cancel").addEventListener("click", closePopover);
  popover.querySelector("#review-popover-save").addEventListener("click", save);
  document.addEventListener("mousedown", onOutside, true);
  document.addEventListener("keydown", onKey, true);

  activePopover = {
    trigger,
    element: popover,
    dispose: closePopover,
    includeInDraft(payload) {
      const value = textarea.value.trim();
      if (value) options.apply(payload, value);
    },
    canSubmit() {
      if (textarea.value.trim() === options.initialValue) return true;
      popover.querySelector("[role='status']").textContent =
        "Save or cancel this edit before submitting.";
      textarea.focus();
      return false;
    },
  };
  requestAnimationFrame(() => textarea.focus());
}

function showOverallCommentPopover() {
  showTextPopover(overallCommentButton, {
    title: "Overall review note",
    description: "Prepended to the generated prompt above inline comments.",
    initialValue: state.overallComment,
    placeholder: "High-level notes for this review...",
    saveLabel: "Save note",
    apply(target, value) {
      target.overallComment = value;
    },
    render: reviewNavigation.renderTree,
  });
}

function showFileCommentPopover() {
  const file = reviewNavigation.activeFile();
  if (!file) return;
  const comment = annotateCommentWithCommit({
    id: `${Date.now()}:${Math.random().toString(16).slice(2)}`,
    fileId: file.id,
    scope: state.currentScope,
    side: "file",
    startLine: null,
    endLine: null,
  });
  showTextPopover(fileCommentButton, {
    title: `File comment — ${getScopeDisplayPath(file, state.currentScope)}`,
    description: `Applies to the whole file in ${reviewNavigation.scopeLabel(state.currentScope).toLowerCase()}.`,
    initialValue: "",
    placeholder: "Comment on the whole file...",
    saveLabel: "Add comment",
    apply(target, value) {
      if (value) target.comments.push({ ...comment, body: value });
    },
    render: updateCommentsUI,
  });
}

function layoutEditor() {
  const width = editorContainerEl.clientWidth;
  const height = editorContainerEl.clientHeight;
  if (width <= 0 || height <= 0) return;
  if (diffEditor) diffEditor.layout({ width, height });
  if (singleEditor) singleEditor.layout({ width, height });
}

function clearViewZones() {
  if (activeViewZones.length === 0) return;
  const zonesByEditor = new Map();
  for (const zone of activeViewZones) {
    if (!zone.editor) continue;
    const zones = zonesByEditor.get(zone.editor) ?? [];
    zones.push(zone.id);
    zonesByEditor.set(zone.editor, zones);
  }
  for (const [editor, zoneIds] of zonesByEditor.entries()) {
    editor.changeViewZones((accessor) => {
      for (const id of zoneIds) accessor.removeZone(id);
    });
  }
  activeViewZones = [];
}

function renderCommentDOM(comment, onDelete) {
  const container = document.createElement("div");
  container.className = "view-zone-container";
  const title =
    comment.side === "file"
      ? `File comment • ${reviewNavigation.scopeLabel(comment.scope)}`
      : `${comment.side === "original" ? "Original" : "Modified"} line ${comment.startLine} • ${reviewNavigation.scopeLabel(comment.scope)}`;

  container.innerHTML = `
    <div class="mb-2 flex items-center justify-between gap-3">
      <div class="text-xs font-semibold text-review-text">${escapeHtml(title)}</div>
      <button data-action="delete" class="cursor-pointer rounded-md border border-transparent bg-transparent px-2 py-1 text-xs font-medium text-review-muted hover:bg-red-500/10 hover:text-red-400">Delete</button>
    </div>
    <textarea data-comment-id="${escapeHtml(comment.id)}" class="scrollbar-thin min-h-[76px] w-full resize-y rounded-md border border-review-border bg-[#010409] px-3 py-2 text-sm text-review-text outline-none focus:border-review-accent focus:ring-1 focus:ring-review-accent" placeholder="Leave a comment"></textarea>
  `;
  const textarea = container.querySelector("textarea");
  textarea.value = comment.body || "";
  textarea.addEventListener("input", () => {
    comment.body = textarea.value;
  });
  container.querySelector("[data-action='delete']").addEventListener("click", onDelete);
  if (!comment.body) setTimeout(() => textarea.focus(), 50);
  return container;
}

function canCommentOnSide(file, side) {
  if (!file || file.kind !== "text") return false;
  const comparison = activeComparison();
  if (side === "original") {
    return comparison?.hasOriginal ?? false;
  }
  return comparison != null ? comparison.hasModified : file.hasWorkingTreeFile;
}

function isActiveFileReady() {
  const file = reviewNavigation.activeFile();
  if (!file) return false;
  const requestState = getRequestState(file.id, state.currentScope);
  return requestState.contents != null && requestState.error == null;
}

function syncViewZones() {
  clearViewZones();
  if (!isActiveFileReady()) return;
  const file = reviewNavigation.activeFile();
  if (!file) return;

  const usingSingleEditor = activeFileUsesSingleEditor();
  const originalEditor = usingSingleEditor ? null : diffEditor?.getOriginalEditor?.();
  const modifiedEditor = usingSingleEditor ? singleEditor : diffEditor?.getModifiedEditor?.();
  if (!modifiedEditor || (!usingSingleEditor && !originalEditor)) return;

  const inlineComments = state.comments.filter(
    (comment) =>
      comment.fileId === file.id && comment.scope === state.currentScope && comment.side !== "file",
  );

  inlineComments.forEach((item) => {
    const editor = item.side === "original" ? originalEditor : modifiedEditor;
    if (!editor) return;
    const domNode = renderCommentDOM(item, () => {
      state.comments = state.comments.filter((comment) => comment.id !== item.id);
      updateCommentsUI();
    });

    editor.changeViewZones((accessor) => {
      const lineCount =
        typeof item.body === "string" && item.body.length > 0 ? item.body.split("\n").length : 1;
      const id = accessor.addZone({
        afterLineNumber: item.startLine,
        heightInPx: Math.max(150, lineCount * 22 + 86),
        domNode,
      });
      activeViewZones.push({ id, editor });
    });
  });
}

function updateDecorations() {
  if (!monacoApi) return;
  const file = reviewNavigation.activeFile();
  const comments = file
    ? state.comments.filter(
        (comment) =>
          comment.fileId === file.id &&
          comment.scope === state.currentScope &&
          comment.side !== "file",
      )
    : [];
  const originalRanges = [];
  const modifiedRanges = [];

  for (const comment of comments) {
    const range = {
      range: new monacoApi.Range(comment.startLine, 1, comment.startLine, 1),
      options: {
        isWholeLine: true,
        className:
          comment.side === "original"
            ? "review-comment-line-original"
            : "review-comment-line-modified",
        glyphMarginClassName:
          comment.side === "original"
            ? "review-comment-glyph-original"
            : "review-comment-glyph-modified",
      },
    };
    if (comment.side === "original") originalRanges.push(range);
    else modifiedRanges.push(range);
  }

  if (diffEditor) {
    originalDecorations = diffEditor
      .getOriginalEditor()
      .deltaDecorations(originalDecorations, originalRanges);
    modifiedDecorations = diffEditor
      .getModifiedEditor()
      .deltaDecorations(modifiedDecorations, activeFileUsesSingleEditor() ? [] : modifiedRanges);
  }
  singleDecorations = singleEditor
    ? singleEditor.deltaDecorations(
        singleDecorations,
        activeFileUsesSingleEditor() ? modifiedRanges : [],
      )
    : [];
}

function renderFileComments() {
  fileCommentsContainer.innerHTML = "";
  const file = reviewNavigation.activeFile();
  if (!file) {
    fileCommentsContainer.className = "hidden overflow-hidden px-0 py-0";
    return;
  }

  const fileComments = state.comments.filter(
    (comment) =>
      comment.fileId === file.id && comment.scope === state.currentScope && comment.side === "file",
  );

  if (fileComments.length === 0) {
    fileCommentsContainer.className = "hidden overflow-hidden px-0 py-0";
    return;
  }

  fileCommentsContainer.className =
    "border-b border-review-border bg-[#0d1117] px-4 py-4 space-y-4";
  fileComments.forEach((comment) => {
    const dom = renderCommentDOM(comment, () => {
      state.comments = state.comments.filter((item) => item.id !== comment.id);
      updateCommentsUI();
    });
    dom.className = "rounded-lg border border-review-border bg-review-panel p-4";
    fileCommentsContainer.appendChild(dom);
  });
}

function getPlaceholderContents(file, scope) {
  const path = getScopeDisplayPath(file, scope);
  const requestState = getRequestState(file.id, scope);
  if (requestState.error) {
    const body = `Failed to load ${path}\n\n${requestState.error}`;
    return {
      originalContent: body,
      modifiedContent: body,
      kind: file.kind,
      mimeType: file.mimeType,
      originalExists: false,
      modifiedExists: false,
      originalPreviewUrl: null,
      modifiedPreviewUrl: null,
    };
  }
  const body = `Loading ${path}...`;
  return {
    originalContent: body,
    modifiedContent: body,
    kind: file.kind,
    mimeType: file.mimeType,
    originalExists: false,
    modifiedExists: false,
    originalPreviewUrl: null,
    modifiedPreviewUrl: null,
  };
}

function getMountedContents(file, scope = state.currentScope) {
  return getRequestState(file.id, scope).contents || getPlaceholderContents(file, scope);
}

function renderFilePathLabel(path) {
  if (!path) {
    currentFileLabelEl.textContent = "";
    return;
  }
  const idx = path.lastIndexOf("/");
  if (idx < 0) {
    currentFileLabelEl.textContent = path;
    return;
  }
  const dir = path.slice(0, idx + 1);
  const base = path.slice(idx + 1);
  currentFileLabelEl.innerHTML = `<span class="gh-file-path-dir">${escapeHtml(dir)}</span>${escapeHtml(base)}`;
}

function updateFileHeaderMeta(file) {
  if (!file) {
    fileStatusBadgeEl.style.display = "none";
    fileDiffStatsEl.style.display = "none";
    return;
  }
  const status = getActiveStatus(file);
  if (status) {
    fileStatusBadgeEl.style.display = "inline-flex";
    fileStatusBadgeEl.className = reviewNavigation.statusBadgeClass(status);
    fileStatusBadgeEl.textContent = reviewNavigation.statusCode(status);
    fileStatusBadgeEl.title = reviewNavigation.statusLabel(status);
  } else {
    fileStatusBadgeEl.style.display = "none";
  }
  if (file.kind !== "text") {
    fileDiffStatsEl.style.display = "none";
    return;
  }
  const contents = getRequestState(file.id, state.currentScope).contents;
  if (!contents || !activeFileShowsDiff()) {
    fileDiffStatsEl.style.display = "none";
    return;
  }
  const originalLines = contents.originalContent ? contents.originalContent.split("\n").length : 0;
  const modifiedLines = contents.modifiedContent ? contents.modifiedContent.split("\n").length : 0;
  // Cheap estimate — we don't compute a full diff; the counts are naive line
  // deltas, which is enough for the GitHub-style badge.
  const added = Math.max(0, modifiedLines - originalLines);
  const removed = Math.max(0, originalLines - modifiedLines);
  if (added === 0 && removed === 0) {
    fileDiffStatsEl.style.display = "none";
    return;
  }
  fileDiffStatsEl.style.display = "inline-flex";
  fileDiffStatsEl.innerHTML = `${added > 0 ? `<span class="gh-diff-stats-plus">+${added}</span>` : ""}${removed > 0 ? `<span class="gh-diff-stats-minus">−${removed}</span>` : ""}`;
}

// Hide the diff editor while Monaco is computing the diff, then reveal once
// `onDidUpdateDiff` fires AND Monaco has painted the folded layout. Monaco paints
// models asynchronously relative to diff computation — before the diff is ready
// `hideUnchangedRegions` has nothing to fold, so the first frame always shows the
// full file and only collapses on the next tick. That's the layout shift.
function cancelPendingReveal() {
  if (!pendingDiffReveal) return;
  try {
    pendingDiffReveal.listener?.dispose();
  } catch {
    // Ignore stale Monaco disposables during remounts.
  }
  clearTimeout(pendingDiffReveal.timeoutId);
  clearTimeout(pendingDiffReveal.paintId);
  pendingDiffReveal = null;
}

function hideEditorForMount() {
  // Paint an opaque cover OVER Monaco (not on the container itself). This keeps
  // Monaco fully visible to the browser's layout engine so it renders, computes
  // its diff, inserts hide-unchanged view zones and paints the final folded
  // geometry at normal speed. Hiding the container via opacity:0 can make WebKit
  // skip paints/compositing for Monaco's nested absolute children, which in turn
  // makes `onDidUpdateDiff` + RAF reveal land while the fold is still settling.
  if (editorCoverEl) editorCoverEl.dataset.active = "true";
}

function armDiffRevealListener() {
  const reveal = {};
  pendingDiffReveal = reveal;
  const settleOnce = () => {
    if (pendingDiffReveal !== reveal) return;
    cancelPendingReveal();
    revealEditorNow();
  };
  // Attach listener BEFORE setModel to avoid missing a synchronously-fired
  // onDidUpdateDiff event (Monaco can compute diffs synchronously for small files).
  if (!diffEditor || typeof diffEditor.onDidUpdateDiff !== "function") {
    reveal.timeoutId = setTimeout(settleOnce, 0);
    return;
  }
  reveal.listener = diffEditor.onDidUpdateDiff(() => {
    // onDidUpdateDiff only signals that diff DATA is ready. Monaco still needs
    // follow-up frames to insert hide-unchanged view zones and repaint the
    // folded geometry. Wait RAF → force layout → RAF → small setTimeout so the
    // paint pipeline is guaranteed to have flushed before we drop the cover.
    requestAnimationFrame(() => {
      if (pendingDiffReveal !== reveal) return;
      try {
        layoutEditor();
      } catch {
        // Ignore transient layout failures while Monaco settles.
      }
      requestAnimationFrame(() => {
        if (pendingDiffReveal !== reveal || reveal.paintId != null) return;
        reveal.paintId = setTimeout(settleOnce, 40);
      });
    });
  });
  // Safety net: force-reveal after 600ms so the UI never stays hidden on edge
  // cases where onDidUpdateDiff doesn't fire (identical models, Monaco quirks).
  reveal.timeoutId = setTimeout(settleOnce, 600);
}

function revealEditorNow() {
  if (editorCoverEl) editorCoverEl.dataset.active = "false";
}

function mountFile(options = {}) {
  if (!diffEditor || !singleEditor || !monacoApi) return;
  // Loading placeholders and their replacements share a file ID, but not queued frames.
  const mountId = ++editorMountId;
  cancelPendingReveal();
  const onFrame = (callback) =>
    requestAnimationFrame(() => {
      if (mountId === editorMountId) callback();
    });
  const file = reviewNavigation.activeFile();
  if (!file) {
    hideBinaryPreview();
    setTextEditorMode("diff");
    currentFileLabelEl.textContent = "No file selected";
    updateFileHeaderMeta(null);
    clearViewZones();
    if (singleModel) {
      singleEditor.setModel(null);
      singleModel.dispose();
      singleModel = null;
    }
    if (originalModel) originalModel.dispose();
    if (modifiedModel) modifiedModel.dispose();
    originalModel = null;
    modifiedModel = null;
    originalModel = monacoApi.editor.createModel("", "plaintext");
    modifiedModel = monacoApi.editor.createModel("", "plaintext");
    // Apply options BEFORE setModel so Monaco renders the first frame with the
    // correct hideUnchangedRegions / renderSideBySide / added-only state.
    applyEditorOptions();
    hideEditorForMount();
    armDiffRevealListener();
    diffEditor.setModel({ original: originalModel, modified: modifiedModel });
    updateDecorations();
    renderFileComments();
    onFrame(layoutEditor);
    return;
  }

  ensureFileLoaded(file.id, state.currentScope);

  const preserveScroll = options.preserveScroll === true;
  const scrollState = preserveScroll ? captureScrollState() : null;
  const language = inferLanguage(getScopeFilePath(file) || file.path);
  const contents = getMountedContents(file, state.currentScope);

  clearViewZones();
  renderFilePathLabel(getScopeDisplayPath(file, state.currentScope));
  updateFileHeaderMeta(file);

  if (file.kind !== "text") {
    revealEditorNow();
    renderBinaryPreview(file, contents);
    renderFileComments();
    onFrame(layoutEditor);
    return;
  }

  hideBinaryPreview();
  if (originalModel) originalModel.dispose();
  if (modifiedModel) modifiedModel.dispose();
  originalModel = null;
  modifiedModel = null;

  if (activeFileUsesSingleEditor()) {
    setTextEditorMode("single");
    if (singleModel) {
      singleEditor.setModel(null);
      singleModel.dispose();
    }
    singleModel = monacoApi.editor.createModel(contents.modifiedContent, language);
    singleEditor.setModel(singleModel);
    applyEditorOptions();
    hideEditorForMount();
    syncViewZones();
    updateDecorations();
    renderFileComments();
    onFrame(() => {
      layoutEditor();
      onFrame(() => {
        layoutEditor();
        revealEditorNow();
      });
    });
    return;
  }

  setTextEditorMode("diff");
  if (singleModel) {
    singleEditor.setModel(null);
    singleModel.dispose();
    singleModel = null;
  }

  originalModel = monacoApi.editor.createModel(contents.originalContent, language);
  modifiedModel = monacoApi.editor.createModel(contents.modifiedContent, language);

  // Apply options BEFORE setModel. Otherwise Monaco first renders the new diff
  // using the PREVIOUS file's options (e.g. hideUnchangedRegions off because the
  // last file was added-only, or a stale renderSideBySide value) and only collapses
  // once updateOptions runs a frame later — causing a visible layout shift.
  applyEditorOptions();
  hideEditorForMount();
  armDiffRevealListener();
  diffEditor.setModel({ original: originalModel, modified: modifiedModel });
  // Re-apply editor options AFTER setModel: Monaco can derive original-side
  // wrap overrides (`wordWrapOverride1`) from the swapped-in model, leaving the
  // pre-setModel `applyEditorOptions()` call partially overridden. A second
  // call ensures both sides observe the user's wrap toggle symmetrically.
  applyEditorOptions();
  syncViewZones();
  updateDecorations();
  renderFileComments();
  onFrame(() => {
    layoutEditor();
    if (options.restoreFileScroll) restoreFileScrollPosition();
    if (options.preserveScroll) restoreScrollState(scrollState);
    setTimeout(() => {
      if (mountId !== editorMountId) return;
      layoutEditor();
      if (options.restoreFileScroll) restoreFileScrollPosition();
      if (options.preserveScroll) restoreScrollState(scrollState);
    }, 50);
  });
}

function syncCommentBodiesFromDOM() {
  const textareas = document.querySelectorAll("textarea[data-comment-id]");
  textareas.forEach((textarea) => {
    const commentId = textarea.getAttribute("data-comment-id");
    const comment = state.comments.find((item) => item.id === commentId);
    if (comment) comment.body = textarea.value;
  });
}

function buildSubmitPayload() {
  syncCommentBodiesFromDOM();
  return {
    type: "submit",
    overallComment: state.overallComment.trim(),
    comments: state.comments
      .map((comment) => ({ ...comment, body: comment.body.trim() }))
      .filter((comment) => comment.body.length > 0),
  };
}

function hasSubmitPayloadContent(payload) {
  return payload.overallComment.length > 0 || payload.comments.length > 0;
}

function submitDraftOnClose() {
  if (suppressAutoSubmitOnClose) return;
  const payload = buildSubmitPayload();
  activePopover?.includeInDraft(payload);
  if (!hasSubmitPayloadContent(payload)) return;
  suppressAutoSubmitOnClose = true;
  window.glimpse?.send?.({ ...payload, draft: true });
}

function updateCommentsUI() {
  reviewNavigation.renderTree();
  syncViewZones();
  updateDecorations();
  renderFileComments();
}

function renderAll(options = {}) {
  reviewNavigation.renderTree();
  reviewNavigation.renderCommitList();
  submitButton.disabled = state.assetInitFailed;
  if (state.assetInitFailed) {
    renderFileComments();
    return;
  }
  if (diffEditor && singleEditor && monacoApi) {
    mountFile(options);
    requestAnimationFrame(() => {
      layoutEditor();
      setTimeout(layoutEditor, 50);
    });
  } else {
    renderFileComments();
  }
}

// Navigation owns sidebar/tree/scope presentation and file selection. App callbacks
// retain editor lifecycle, host requests and comment/editor UI coordination.
const reviewNavigation = window.__createReviewNavigation({
  reviewData,
  state,
  elements: {
    sidebarEl,
    sidebarTitleEl,
    toggleSidebarButton,
    scopeBranchButton,
    scopeCommitsButton,
    scopeAllButton,
    commitPickerEl,
    commitListEl,
    fileTreeEl,
    summaryEl,
    refreshReviewButton,
  },
  icons: {
    OCTICON_CHEVRON_DOWN,
    OCTICON_CHEVRON_RIGHT,
    OCTICON_FOLDER,
    OCTICON_FILE,
  },
  callbacks: {
    escapeHtml,
    getRequestState,
    getActiveStatus,
    isFileReviewed,
    fileKindBadgeMarkup,
    saveCurrentScrollPosition,
    renderAll,
    ensureFileLoaded,
    ensureCommitFilesLoaded,
    updateToggleButtons,
  },
});

function getFocusedTextEditor() {
  const editors = [
    singleEditor,
    diffEditor?.getModifiedEditor?.(),
    diffEditor?.getOriginalEditor?.(),
  ].filter(Boolean);
  return editors.find((editor) => editor?.hasTextFocus?.() || editor?.hasWidgetFocus?.()) ?? null;
}

function getEditorSelectionText(editor) {
  const model = editor?.getModel?.();
  const selections = editor?.getSelections?.() ?? [];
  if (!model || selections.length === 0) return "";
  return selections
    .filter((selection) => !selection.isEmpty())
    .map((selection) => model.getValueInRange(selection))
    .join("\n");
}

window.__reviewClipboard = {
  getSelectedText() {
    const editor = getFocusedTextEditor();
    return editor ? getEditorSelectionText(editor) : "";
  },
  selectAll() {
    const editor = getFocusedTextEditor();
    const model = editor?.getModel?.();
    if (!editor || !model) return false;
    editor.setSelection(model.getFullModelRange());
    return true;
  },
};

function createGlyphHoverActions(editor, side) {
  let hoverDecoration = [];

  function openDraftAtLine(line) {
    const file = reviewNavigation.activeFile();
    if (!file || !canCommentOnSide(file, side) || !isActiveFileReady()) return;
    state.comments.push(
      annotateCommentWithCommit({
        id: `${Date.now()}:${Math.random().toString(16).slice(2)}`,
        fileId: file.id,
        scope: state.currentScope,
        side,
        startLine: line,
        endLine: line,
        body: "",
      }),
    );
    updateCommentsUI();
    editor.revealLineInCenter(line);
  }

  editor.onMouseMove((event) => {
    const file = reviewNavigation.activeFile();
    if (!file || !canCommentOnSide(file, side) || !isActiveFileReady()) {
      hoverDecoration = editor.deltaDecorations(hoverDecoration, []);
      return;
    }

    const target = event.target;
    if (
      target.type === monacoApi.editor.MouseTargetType.GUTTER_GLYPH_MARGIN ||
      target.type === monacoApi.editor.MouseTargetType.GUTTER_LINE_NUMBERS
    ) {
      const line = target.position?.lineNumber;
      if (!line) return;
      hoverDecoration = editor.deltaDecorations(hoverDecoration, [
        {
          range: new monacoApi.Range(line, 1, line, 1),
          options: { glyphMarginClassName: "review-glyph-plus" },
        },
      ]);
    } else {
      hoverDecoration = editor.deltaDecorations(hoverDecoration, []);
    }
  });

  editor.onMouseLeave(() => {
    hoverDecoration = editor.deltaDecorations(hoverDecoration, []);
  });

  editor.onMouseDown((event) => {
    const file = reviewNavigation.activeFile();
    if (!file || !canCommentOnSide(file, side) || !isActiveFileReady()) return;

    const target = event.target;
    if (
      target.type === monacoApi.editor.MouseTargetType.GUTTER_GLYPH_MARGIN ||
      target.type === monacoApi.editor.MouseTargetType.GUTTER_LINE_NUMBERS
    ) {
      const line = target.position?.lineNumber;
      if (!line) return;
      openDraftAtLine(line);
    }
  });
}

window.__reviewReceive = (message) => {
  if (!message || typeof message !== "object") return;

  if (message.type === "clipboard-data") {
    window.__reviewReceiveClipboardData?.(message);
    return;
  }

  if (message.type === "working-tree-changed") {
    const observedAt = Date.now();
    state.localChangesDetected = true;
    state.lastLocalChangeDetectedAt = message.changedAt ?? observedAt;
    state.lastLocalChangeObservedAt = observedAt;
    reviewNavigation.renderTree();
    return;
  }

  if (message.type === "review-data") {
    if (state.reviewDataRequestId !== message.requestId) return;
    const nextCommits = Array.isArray(message.commits) ? message.commits : [];
    clearRefreshableFileState();
    window.__reconcileReviewCommitState(state, reviewData.commits, nextCommits);
    reviewData.files = Array.isArray(message.files) ? message.files : [];
    reviewData.commits = nextCommits;
    reviewData.branchBaseRef = message.branchBaseRef ?? null;
    reviewData.branchMergeBaseSha = message.branchMergeBaseSha ?? null;
    reviewData.repositoryHasHead = message.repositoryHasHead === true;
    const requestStartedAt = state.reviewDataRequestStartedAt;
    state.reviewDataRequestId = null;
    state.reviewDataRequestStartedAt = null;
    state.lastWorkingTreeLoadAt = null;
    const localChangeAfterRequest =
      requestStartedAt == null ||
      (state.lastLocalChangeObservedAt != null &&
        state.lastLocalChangeObservedAt > requestStartedAt);
    if (!localChangeAfterRequest) {
      state.localChangesDetected = false;
      state.lastLocalChangeDetectedAt = null;
      state.lastLocalChangeObservedAt = null;
    }
    if (!reviewData.commits.some((commit) => commit.sha === state.selectedCommitSha)) {
      state.selectedCommitSha = reviewData.commits[0]?.sha ?? null;
    }
    reviewNavigation.renderCommitList();
    renderAll({ restoreFileScroll: false });
    if (state.currentScope === "commits" && state.selectedCommitSha) {
      ensureCommitFilesLoaded(state.selectedCommitSha, {
        forceRefresh: reviewNavigation.isWorkingTreeCommit(state.selectedCommitSha),
      });
    }
    return;
  }

  if (message.type === "review-data-error") {
    if (state.reviewDataRequestId !== message.requestId) return;
    state.reviewDataRequestId = null;
    state.reviewDataRequestStartedAt = null;
    reviewNavigation.updateReviewRefreshButton();
    alert(`Failed to refresh review data: ${message.message || "Unknown error"}`);
    return;
  }

  if (message.type === "commit-data") {
    if (state.commitRequestIds[message.sha] !== message.requestId) return;
    state.commitFilesBySha[message.sha] = Array.isArray(message.files) ? message.files : [];
    delete state.commitErrors[message.sha];
    delete state.commitRequestIds[message.sha];
    if (reviewNavigation.isWorkingTreeCommit(message.sha)) {
      state.lastWorkingTreeLoadAt = Date.now();
    }
    reviewNavigation.renderCommitList();
    if (state.currentScope === "commits" && state.selectedCommitSha === message.sha) {
      reviewNavigation.ensureActiveFileForScope();
      renderAll({ restoreFileScroll: false });
      const file = reviewNavigation.activeFile();
      if (file) {
        ensureFileLoaded(file.id, state.currentScope, message.sha, {
          forceRefresh: reviewNavigation.isWorkingTreeCommit(message.sha),
        });
      }
    }
    return;
  }

  if (message.type === "commit-error") {
    if (state.commitRequestIds[message.sha] !== message.requestId) return;
    state.commitErrors[message.sha] = message.message || "Unknown error";
    delete state.commitRequestIds[message.sha];
    reviewNavigation.renderCommitList();
    reviewNavigation.updateReviewRefreshButton();
    return;
  }

  const key = cacheKey(message.scope, message.fileId, message.commitSha ?? null);

  if (message.type === "file-data") {
    if (state.pendingRequestIds[key] !== message.requestId) return;
    state.fileContents[key] = {
      originalContent: message.originalContent,
      modifiedContent: message.modifiedContent,
      kind: message.kind,
      mimeType: message.mimeType,
      originalExists: message.originalExists,
      modifiedExists: message.modifiedExists,
      originalPreviewUrl: message.originalPreviewUrl,
      modifiedPreviewUrl: message.modifiedPreviewUrl,
    };
    delete state.fileErrors[key];
    delete state.pendingRequestIds[key];
    reviewNavigation.renderTree();
    if (state.activeFileId === message.fileId && state.currentScope === message.scope) {
      mountFile({ restoreFileScroll: true });
    }
    return;
  }

  if (message.type === "file-error") {
    if (state.pendingRequestIds[key] !== message.requestId) return;
    state.fileErrors[key] = message.message || "Unknown error";
    delete state.pendingRequestIds[key];
    reviewNavigation.renderTree();
    if (state.activeFileId === message.fileId && state.currentScope === message.scope) {
      mountFile({ preserveScroll: false });
    }
  }
};

function setupMonaco() {
  if (reviewAssetConfig.bootstrapError) {
    showAssetFailure(
      "The review window could not finish loading.",
      "TLH could not load its packaged review assets. Close this window and rerun /annotate-git-diff after reinstalling or updating TLH.",
      reviewAssetConfig.bootstrapError,
    );
    return;
  }

  if (!window.require || typeof window.require.config !== "function") {
    showAssetFailure(
      "The review window could not finish loading.",
      "TLH could not initialize the packaged Monaco loader. Close this window and rerun /annotate-git-diff.",
    );
    return;
  }

  const workerSource =
    typeof window.__reviewMonacoWorkerSource === "string" ? window.__reviewMonacoWorkerSource : "";
  const noopWorkerBlob = new Blob(["self.onmessage = () => {};"], { type: "text/javascript" });
  let editorWorkerBlobUrl = null;
  let noopWorkerBlobUrl = null;
  window.MonacoEnvironment = {
    getWorker(_moduleId, label) {
      if (label === "editorWorkerService" || !label || label === "default") {
        if (!editorWorkerBlobUrl) {
          editorWorkerBlobUrl = URL.createObjectURL(
            new Blob([workerSource], { type: "text/javascript" }),
          );
        }
        return new Worker(editorWorkerBlobUrl);
      }
      // Language-service workers (json/css/html/ts) are not needed for a read-only
      // diff viewer. Return a no-op worker so Monaco never tries to load language
      // worker scripts over file://.
      if (!noopWorkerBlobUrl) {
        noopWorkerBlobUrl = URL.createObjectURL(noopWorkerBlob);
      }
      return new Worker(noopWorkerBlobUrl);
    },
  };
  window.addEventListener(
    "unload",
    () => {
      if (editorWorkerBlobUrl) URL.revokeObjectURL(editorWorkerBlobUrl);
      if (noopWorkerBlobUrl) URL.revokeObjectURL(noopWorkerBlobUrl);
      editorWorkerBlobUrl = null;
      noopWorkerBlobUrl = null;
    },
    { once: true },
  );

  let settled = false;
  const settleFailure = (message, error) => {
    if (settled) return;
    settled = true;
    showAssetFailure(
      "The review window could not finish loading.",
      message,
      formatAssetErrorDetail(error),
    );
    updateToggleButtons();
  };
  const settleSuccess = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(loadTimeoutId);
    clearAssetFailure();
    return true;
  };
  const loadTimeoutId = setTimeout(() => {
    settleFailure(
      "TLH timed out while loading the packaged Monaco editor. Close this window and rerun /annotate-git-diff.",
      "Timed out waiting for Monaco to finish loading.",
    );
  }, 10000);

  try {
    // Disable the vs/css AMD plugin so Monaco does not try to inject <link> elements
    // pointing to file:// URLs. Monaco's CSS is already inlined as a <style> block.
    window.require.config({
      config: {
        "vs/css": { disabled: true },
      },
    });
  } catch (error) {
    clearTimeout(loadTimeoutId);
    settleFailure(
      "TLH could not configure the packaged Monaco editor. Close this window and rerun /annotate-git-diff.",
      error,
    );
    return;
  }

  window.require(
    ["vs/index"],
    (loadedMonacoApi) => {
      if (
        !loadedMonacoApi?.editor ||
        !loadedMonacoApi?.languages ||
        typeof loadedMonacoApi.Range !== "function"
      ) {
        clearTimeout(loadTimeoutId);
        settleFailure(
          "TLH could not initialize the packaged Monaco editor. Close this window and rerun /annotate-git-diff.",
          "The packaged vs/index module did not return the expected Monaco API.",
        );
        return;
      }
      if (!settleSuccess()) return;
      monacoApi = loadedMonacoApi;

      // GitHub-style diff colors.
      monacoApi.editor.defineTheme("review-dark", {
        base: "vs-dark",
        inherit: true,
        rules: [],
        colors: {
          "editor.background": "#0d1117",
          "editor.foreground": "#f0f6fc",
          "editorLineNumber.foreground": "#6e7681",
          "editorLineNumber.activeForeground": "#c9d1d9",
          "editorGutter.background": "#0d1117",
          "diffEditor.insertedLineBackground": "#1c7c3c33",
          "diffEditor.insertedTextBackground": "#2ea04366",
          "diffEditor.removedLineBackground": "#b62a2233",
          "diffEditor.removedTextBackground": "#f8514966",
          "diffEditor.border": "#30363d",
          "editorOverviewRuler.border": "#30363d",
        },
      });
      monacoApi.editor.setTheme("review-dark");

      // SECURITY NOTE (plain-text/read-only boundary):
      // Both editors below are read-only plain-text diff views (readOnly: true,
      // originalEditable: false). No MarkdownString, renderMarkdown, hover
      // providers, completion providers, setModelMarkers, or trusted-HTML paths
      // are used anywhere in this extension. Keep those rendering paths disabled.
      // Do NOT add MarkdownString, renderMarkdown, hover/completion rendering,
      // or trusted-HTML support without a fresh security review of the resulting
      // behavior and dependencies, and update this co-located security note.
      diffEditor = monacoApi.editor.createDiffEditor(diffEditorHostEl, {
        automaticLayout: true,
        renderSideBySide: activeFileShowsDiff(),
        readOnly: true,
        originalEditable: false,
        // GitHub-style review: no minimap and no diff overview ruler on the side.
        // Those were the panels that visibly flashed during remount because Monaco
        // repaints them as hide-unchanged view zones settle.
        minimap: { enabled: false },
        renderOverviewRuler: false,
        overviewRulerLanes: 0,
        diffWordWrap: "on",
        scrollBeyondLastLine: false,
        lineNumbersMinChars: 4,
        glyphMargin: true,
        folding: true,
        lineDecorationsWidth: 10,
        overviewRulerBorder: false,
        wordWrap: "on",
      });

      singleEditor = monacoApi.editor.create(singleEditorHostEl, {
        automaticLayout: true,
        readOnly: true,
        minimap: { enabled: false },
        renderOverviewRuler: false,
        overviewRulerLanes: 0,
        scrollBeyondLastLine: false,
        lineNumbersMinChars: 4,
        glyphMargin: true,
        folding: true,
        lineDecorationsWidth: 10,
        overviewRulerBorder: false,
        wordWrap: state.wrapLines ? "on" : "off",
      });

      createGlyphHoverActions(diffEditor.getOriginalEditor(), "original");
      createGlyphHoverActions(diffEditor.getModifiedEditor(), "modified");
      createGlyphHoverActions(singleEditor, "modified");

      if (typeof ResizeObserver !== "undefined") {
        editorResizeObserver = new ResizeObserver(() => {
          layoutEditor();
        });
        editorResizeObserver.observe(editorContainerEl);
      }

      requestAnimationFrame(() => {
        layoutEditor();
        setTimeout(layoutEditor, 50);
        setTimeout(layoutEditor, 150);
      });

      mountFile();
      updateToggleButtons();
    },
    (error) => {
      clearTimeout(loadTimeoutId);
      settleFailure(
        "TLH could not load the packaged Monaco editor. Close this window and rerun /annotate-git-diff.",
        error,
      );
    },
  );
}

window.addEventListener("beforeunload", submitDraftOnClose);
window.addEventListener("pagehide", submitDraftOnClose);

submitButton.addEventListener("click", () => {
  if (activePopover && !activePopover.canSubmit()) return;
  const payload = buildSubmitPayload();
  suppressAutoSubmitOnClose = true;
  window.glimpse.send({ ...payload, draft: false });
  window.glimpse.close();
});

cancelButton.addEventListener("click", () => {
  suppressAutoSubmitOnClose = true;
  window.glimpse.send({ type: "cancel" });
  window.glimpse.close();
});

overallCommentButton.addEventListener("click", () => {
  showOverallCommentPopover();
});

fileCommentButton.addEventListener("click", () => {
  showFileCommentPopover();
});

if (refreshReviewButton) {
  refreshReviewButton.addEventListener("click", () => {
    refreshReviewData();
  });
}

toggleUnchangedButton.addEventListener("click", () => {
  state.hideUnchanged = !state.hideUnchanged;
  applyEditorOptions();
  updateToggleButtons();
  requestAnimationFrame(layoutEditor);
});

toggleWrapButton.addEventListener("click", () => {
  state.wrapLines = !state.wrapLines;
  applyEditorOptions();
  updateToggleButtons();
  requestAnimationFrame(() => {
    layoutEditor();
    setTimeout(layoutEditor, 50);
  });
});

toggleReviewedButton.addEventListener("click", () => {
  const file = reviewNavigation.activeFile();
  if (!file) return;
  state.reviewedFiles[file.id] = !isFileReviewed(file.id);
  reviewNavigation.renderTree();
});

scopeBranchButton.addEventListener("click", () => {
  reviewNavigation.switchScope("branch");
});

scopeCommitsButton.addEventListener("click", () => {
  reviewNavigation.switchScope("commits");
});

scopeAllButton.addEventListener("click", () => {
  reviewNavigation.switchScope("all");
});

toggleSidebarButton.addEventListener("click", () => {
  reviewNavigation.toggleSidebar();
  requestAnimationFrame(() => {
    layoutEditor();
    setTimeout(layoutEditor, 50);
  });
});

const fileCollapseButton = document.getElementById("file-collapse-button");
if (fileCollapseButton) {
  fileCollapseButton.addEventListener("click", () => {
    const collapsed = editorContainerEl.style.display === "none";
    editorContainerEl.style.display = collapsed ? "" : "none";
    fileCollapseButton.dataset.active = collapsed ? "true" : "false";
    fileCollapseButton.title = collapsed ? "Collapse file" : "Expand file";
    const svg = fileCollapseButton.querySelector("svg path");
    if (svg) {
      svg.setAttribute(
        "d",
        collapsed
          ? "M12.78 6.22a.749.749 0 0 1 0 1.06l-4.25 4.25a.749.749 0 0 1-1.06 0L3.22 7.28a.749.749 0 1 1 1.06-1.06L8 9.939l3.72-3.719a.749.749 0 0 1 1.06 0Z"
          : "M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z",
      );
    }
    requestAnimationFrame(() => {
      layoutEditor();
      setTimeout(layoutEditor, 50);
    });
  });
}

sidebarSearchInputEl.addEventListener("input", () => {
  reviewNavigation.setFileFilter(sidebarSearchInputEl.value);
});

sidebarSearchInputEl.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    sidebarSearchInputEl.value = "";
    reviewNavigation.setFileFilter("");
  }
});

if (state.currentScope === "commits" && state.selectedCommitSha) {
  ensureCommitFilesLoaded(state.selectedCommitSha);
}
reviewNavigation.ensureActiveFileForScope();
reviewNavigation.renderTree();
reviewNavigation.renderCommitList();
renderFileComments();
reviewNavigation.updateSidebarLayout();
setupMonaco();
