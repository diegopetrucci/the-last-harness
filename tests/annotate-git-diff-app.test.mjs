import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { FakeElement, sidebarRows } from "./annotate-git-diff-test-helpers.mjs";

const sources = ["review-state.js", "review-navigation.js", "app.js"].map((name) => ({
  name,
  text: readFileSync(
    new URL(`../extensions/annotate-git-diff/web/${name}`, import.meta.url),
    "utf8",
  ),
}));

const DRAW_SIDEBAR_FROM_SCRATCH = `(() => {
  const elements = new Proxy({}, {
    get: (drawn, name) => (drawn[name] ??= document.createElement("div")),
  });
  window.__createReviewNavigation({
    reviewData,
    state,
    elements,
    icons: { OCTICON_CHEVRON_DOWN, OCTICON_CHEVRON_RIGHT, OCTICON_FOLDER, OCTICON_FILE },
    callbacks: {
      escapeHtml,
      getRequestState,
      getActiveStatus,
      isFileReviewed,
      fileKindBadgeMarkup,
      updateToggleButtons() {},
    },
  }).renderTree();
  return elements;
})()`;

function makeFile(path, inGitDiff = true) {
  return {
    id: path,
    path,
    kind: "text",
    inGitDiff,
    worktreeStatus: inGitDiff ? "modified" : null,
    gitDiff: inGitDiff ? { status: "modified", hasOriginal: true, hasModified: true } : null,
  };
}

function addedFile(path) {
  return {
    ...makeFile(path),
    worktreeStatus: "added",
    gitDiff: { status: "added", hasOriginal: false, hasModified: true },
  };
}

// Keep editor loading deferred so sidebar tests can exercise the UI before Monaco is ready.
function openReview({ files, commits = [] }) {
  const elements = new Map();
  const sent = [];
  const windowEvents = new FakeElement("window");
  let closed = 0;
  let buttonsCreated = 0;
  const document = Object.assign(new FakeElement("document"), {
    body: new FakeElement("body"),
    documentElement: { clientWidth: 1200 },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new FakeElement());
      return elements.get(id);
    },
    createElement(tagName) {
      if (tagName === "button") buttonsCreated += 1;
      return new FakeElement(tagName);
    },
    querySelectorAll: () => [],
  });
  document.getElementById("annotate-git-diff-data").textContent = JSON.stringify({
    repoRoot: "/repo",
    files,
    commits,
  });
  const context = vm.createContext({
    document,
    Blob,
    glimpse: { send: (message) => sent.push(message), close: () => closed++ },
    require: Object.assign(() => {}, { config() {} }),
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    requestAnimationFrame() {},
    setTimeout: () => 0,
    clearTimeout() {},
  });
  context.window = context;
  for (const { name, text } of sources) vm.runInContext(text, context, { filename: name });

  const byId = (id) => document.getElementById(id);
  const rows = () => sidebarRows(byId("file-tree"));
  const nameOf = (row) => row.innerHTML.match(/(?:gh-row-name|text-\[13px\])">([^<]*)</)[1];
  const describe = (row) =>
    [
      nameOf(row),
      row.dataset.selected === "true" && "open",
      row.innerHTML.includes(">…<") && "loading",
      row.innerHTML.includes(">!<") && "failed",
      row.style.opacity === "0.6" && "viewed",
      row.innerHTML.match(/gh-comment-count">(\d+)</)?.[1],
    ]
      .filter(Boolean)
      .join(" ");
  const markup = ({ className, type, dataset, style, innerHTML }) => ({
    className,
    type,
    dataset,
    style,
    innerHTML,
  });

  const app = {
    sent,
    rows,
    loadEditors: () => loadEditors(context, byId),
    fileTree: byId("file-tree"),
    clickButton: (id) => byId(id).dispatch("click"),
    clickRow: (name) =>
      rows()
        .find((row) => nameOf(row) === name)
        .dispatch("click"),
    open: (name) => {
      app.clickRow(name);
      return sent.at(-1);
    },
    filter: (value) => {
      byId("sidebar-search-input").value = value;
      byId("sidebar-search-input").dispatch("input");
    },
    selectCommit: (index) => byId("commit-list").children[index].dispatch("click"),
    editNote: (buttonId, note) => {
      byId(buttonId).dispatch("click");
      const popover = document.body.children.at(-1);
      popover.querySelector("#review-popover-text").value = note;
      return popover;
    },
    writeNote: (buttonId, note) =>
      app.editNote(buttonId, note).querySelector("#review-popover-save").dispatch("click"),
    key: (key, modifiers) =>
      document.dispatch("keydown", { key, preventDefault() {}, ...modifiers }),
    submit() {
      document.dispatch("mousedown", { target: byId("submit-button").querySelector("svg") });
      app.clickButton("submit-button");
    },
    dismiss() {
      windowEvents.dispatch("beforeunload");
      windowEvents.dispatch("pagehide");
    },
    get closed() {
      return closed;
    },
    deleteFileComment: () =>
      byId("file-comments-container")
        .children[0].querySelector("[data-action='delete']")
        .dispatch("click"),
    receive: (message) => context.__reviewReceive(message),
    loaded: (request) =>
      context.__reviewReceive({
        ...request,
        type: "file-data",
        originalContent: "before",
        modifiedContent: "after",
      }),
    failed: (request) =>
      context.__reviewReceive({ ...request, type: "file-error", message: "No such file" }),
    measure: (action) => {
      const before = rows().map((row) => ({ row, writes: row.innerHTMLWrites }));
      buttonsCreated = 0;
      action();
      return {
        rowsBuilt: buttonsCreated,
        rowsRedrawn: before.reduce(
          (total, { row, writes }) => total + row.innerHTMLWrites - writes,
          0,
        ),
      };
    },
    // Rows are updated in place, so every look at them also compares them with a fresh sidebar.
    sidebar: () => {
      const fresh = vm.runInContext(DRAW_SIDEBAR_FROM_SCRATCH, context);
      assert.deepEqual(rows().map(markup), sidebarRows(fresh.fileTreeEl).map(markup));
      assert.equal(byId("summary").textContent, fresh.summaryEl.textContent);
      assert.equal(byId("sidebar-title").textContent, fresh.sidebarTitleEl.textContent);
      if (rows().length === 0) {
        assert.equal(byId("file-tree").innerHTML, fresh.fileTreeEl.innerHTML);
      }
      return rows().map(describe);
    },
    summary: () => byId("summary").textContent,
    emptyMessage: () =>
      byId("file-tree")
        .innerHTML.replace(/<[^>]*>/g, "")
        .trim(),
  };
  return app;
}

function loadEditors(context, byId) {
  const frames = [];
  const timers = new Set();
  const listeners = new Set();
  const pane = () => ({
    layout() {},
    updateOptions() {},
    setModel() {
      this.top = this.left = 0;
    },
    deltaDecorations: () => [],
    top: 0,
    left: 0,
    getScrollTop() {
      return this.top;
    },
    getScrollLeft() {
      return this.left;
    },
    setScrollTop(value) {
      this.top = value;
    },
    setScrollLeft(value) {
      this.left = value;
    },
    offset() {
      return [this.top, this.left];
    },
  });
  const original = pane();
  const modified = pane();
  Object.assign(context, {
    requestAnimationFrame: (fn) => frames.push(fn),
    setTimeout(fn, delay) {
      const timer = { fn, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
    mockSingle: pane(),
    mockDiff: {
      layout() {},
      updateOptions() {},
      setModel() {
        original.setModel();
        modified.setModel();
      },
      getOriginalEditor: () => original,
      getModifiedEditor: () => modified,
      onDidUpdateDiff(listener) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
    mockApi: { editor: { createModel: () => ({ dispose() {} }) } },
  });
  vm.runInContext(
    "singleEditor = mockSingle; diffEditor = mockDiff; monacoApi = mockApi; mountFile();",
    context,
  );
  return {
    single: context.mockSingle,
    original,
    modified,
    paint() {
      this.update();
      this.frame();
      this.frame();
      this.fire(40);
      this.fire(50);
    },
    update: () => [...listeners].forEach((fn) => fn()),
    frame: () => frames.splice(0).forEach((fn) => fn()),
    fire(delay) {
      for (const timer of timers) {
        if (timer.delay !== delay) continue;
        timers.delete(timer);
        timer.fn();
      }
    },
    cover: () => ({
      active: byId("editor-cover").dataset.active === "true",
      listeners: listeners.size,
      fallbacks: [...timers].filter((timer) => timer.delay === 600).length,
    }),
  };
}

for (const frames of [0, 1, 2]) {
  test(`replacing a loading diff after ${frames} frames keeps its successor covered`, () => {
    const app = openReview({ files: [makeFile("a.js")] });
    const editor = app.loadEditors();
    editor.update();
    for (let i = 0; i < frames; i++) editor.frame();
    app.loaded(app.sent.at(-1));
    editor.frame();
    editor.frame();
    editor.fire(40);
    assert.deepEqual(editor.cover(), { active: true, listeners: 1, fallbacks: 1 });

    editor.update();
    editor.frame();
    editor.frame();
    assert.equal(editor.cover().active, true);
    editor.fire(40);
    assert.deepEqual(editor.cover(), { active: false, listeners: 0, fallbacks: 0 });
  });
}

test("a pending single editor reveal leaves the next diff covered until its fallback", () => {
  const app = openReview({ files: [addedFile("a.js"), makeFile("b.js")] });
  const editor = app.loadEditors();
  editor.frame();
  app.open("b.js");
  editor.frame();
  editor.frame();
  assert.deepEqual(editor.cover(), { active: true, listeners: 1, fallbacks: 1 });
  editor.fire(600);
  assert.deepEqual(editor.cover(), { active: false, listeners: 0, fallbacks: 0 });
});

for (const scope of ["Branch", "Commits", "All"]) {
  test(`${scope} restores the visible panes of added and modified files independently`, () => {
    const files = [addedFile("a.js"), makeFile("b.js")];
    const app = openReview(
      scope === "Commits"
        ? {
            files: [],
            commits: [
              { sha: "c1", shortSha: "c1", subject: "First", kind: "commit" },
              { sha: "c2", shortSha: "c2", subject: "Second", kind: "commit" },
            ],
          }
        : { files },
    );
    if (scope === "Commits") app.receive({ ...app.sent.at(-1), type: "commit-data", files });
    if (scope === "All") app.clickButton("scope-all-button");
    const editor = app.loadEditors();
    app.clickButton("toggle-wrap-button");
    app.loaded(app.sent.at(-1));
    editor.paint();
    const added = scope === "All" ? editor.modified : editor.single;
    added.setScrollTop(480);
    added.setScrollLeft(24);

    app.loaded(app.open("b.js"));
    editor.paint();
    assert.deepEqual(editor.modified.offset(), [0, 0]);
    editor.original.setScrollTop(36);
    editor.original.setScrollLeft(9);
    editor.modified.setScrollTop(78);
    editor.modified.setScrollLeft(3);

    app.open("a.js");
    editor.paint();
    assert.deepEqual(added.offset(), [480, 24]);
    app.open("b.js");
    editor.paint();
    assert.deepEqual(editor.original.offset(), [36, 9]);
    assert.deepEqual(editor.modified.offset(), [78, 3]);

    if (scope === "Commits") {
      app.selectCommit(1);
      app.receive({ ...app.sent.at(-1), type: "commit-data", files });
      app.loaded(app.sent.at(-1));
      editor.paint();
      assert.deepEqual(editor.single.offset(), [0, 0]);
    }
  });
}

test("switching again before layout keeps both saved positions", () => {
  const app = openReview({ files: [addedFile("a.js"), makeFile("b.js")] });
  const editor = app.loadEditors();
  app.loaded(app.sent.at(-1));
  editor.paint();
  editor.single.setScrollTop(120);
  app.loaded(app.open("b.js"));
  editor.paint();
  editor.modified.setScrollTop(240);
  app.open("a.js");
  editor.frame();
  app.open("b.js");
  app.open("a.js");
  editor.paint();
  assert.equal(editor.single.getScrollTop(), 120);
  app.open("b.js");
  editor.paint();
  assert.equal(editor.modified.getScrollTop(), 240);
});

test("loading and failed models cannot replace a saved scroll position after refresh", () => {
  const files = [addedFile("a.js"), makeFile("b.js")];
  const app = openReview({ files });
  const editor = app.loadEditors();
  app.loaded(app.sent.at(-1));
  editor.paint();
  editor.single.setScrollTop(320);
  app.open("b.js");
  const refresh = () => {
    app.clickButton("refresh-review-button");
    app.receive({ ...app.sent.at(-1), type: "review-data", files, commits: [] });
  };
  refresh();
  const loading = app.open("a.js");
  editor.paint();
  assert.deepEqual(editor.single.offset(), [0, 0]);
  app.open("b.js");
  app.failed(loading);
  app.open("a.js");
  editor.paint();
  assert.deepEqual(editor.single.offset(), [0, 0]);
  app.open("b.js");
  refresh();
  app.loaded(app.open("a.js"));
  editor.paint();
  assert.deepEqual(editor.single.offset(), [320, 0]);
});

test("window close recovers the open overall edit once without submitting it", () => {
  const app = openReview({ files: [makeFile("a.js")] });
  app.writeNote("overall-comment-button", "old");
  const popover = app.editNote("overall-comment-button", "  revised\ntext  ");
  app.key("Enter");
  app.dismiss();
  assert.deepEqual(structuredClone(app.sent), [
    { type: "submit", overallComment: "revised\ntext", comments: [], draft: true },
  ]);
  assert.match(popover.innerHTML, /Ctrl.*⌘.*Enter/);
});

test("window close retains the original commit and file of an unsaved file comment", () => {
  const app = openReview({
    files: [],
    commits: [
      { sha: "abc123", shortSha: "abc", subject: "First", kind: "commit" },
      { sha: "def456", shortSha: "def", subject: "Second", kind: "commit" },
    ],
  });
  app.receive({ ...app.sent.at(-1), type: "commit-data", files: [makeFile("a.js")] });
  app.editNote("file-comment-button", "  pending  ");
  app.selectCommit(1);
  app.dismiss();
  const drafts = app.sent.filter((message) => message.type === "submit");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].draft, true);
  assert.equal(drafts[0].comments.length, 1);
  const { id, ...comment } = drafts[0].comments[0];
  assert.ok(id);
  assert.deepEqual(comment, {
    body: "pending",
    fileId: "a.js",
    side: "file",
    scope: "commits",
    commitSha: "abc123",
    commitShort: "abc",
    commitKind: "commit",
    startLine: null,
    endLine: null,
  });
});

test("Submit waits for an explicit save before sending a revised note", () => {
  const app = openReview({ files: [makeFile("a.js")] });
  app.writeNote("overall-comment-button", "old");
  const popover = app.editNote("overall-comment-button", "revised");
  app.key("Enter");
  app.submit();
  assert.deepEqual(app.sent, []);
  assert.equal(app.closed, 0);
  assert.equal(popover.querySelector("#review-popover-text").focused, true);
  app.key("Enter", { ctrlKey: true });
  app.submit();
  app.dismiss();
  assert.equal(app.closed, 1);
  assert.deepEqual(structuredClone(app.sent), [
    { type: "submit", overallComment: "revised", comments: [], draft: false },
  ]);
});

test("a saved file note appears once and a blank edit stays out of the draft", () => {
  const app = openReview({ files: [makeFile("a.js")] });
  app.editNote("file-comment-button", "keep");
  app.key("Enter", { metaKey: true });
  app.editNote("file-comment-button", "   ");
  app.dismiss();
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].draft, true);
  assert.equal(app.sent[0].overallComment, "");
  assert.deepEqual(
    Array.from(app.sent[0].comments, (c) => c.body),
    ["keep"],
  );
});

test("window close ignores edits explicitly discarded with Cancel or Escape", () => {
  const app = openReview({ files: [makeFile("a.js")] });
  app
    .editNote("file-comment-button", "discard")
    .querySelector("#review-popover-cancel")
    .dispatch("click");
  app.dismiss();
  assert.deepEqual(app.sent, []);
  app.editNote("overall-comment-button", "discard");
  app.key("Escape");
  app.dismiss();
  assert.deepEqual(app.sent, []);
});

function manyFiles(count) {
  return Array.from({ length: count }, (_, index) =>
    makeFile(`packages/pkg-${index % 40}/file-${index}.ts`),
  );
}

for (const count of [7, 210, 3000]) {
  test(`app.js: opening a file with ${count} listed builds no sidebar rows`, () => {
    const app = openReview({ files: manyFiles(count) });
    const mounted = app.rows();
    assert.ok(mounted.length > count);

    // Four redraws: the row left, the row opened, its loading mark on, its loading mark off.
    for (const name of ["file-3.ts", "file-5.ts"]) {
      const cost = app.measure(() => app.loaded(app.open(name)));
      assert.deepEqual(cost, { rowsBuilt: 0, rowsRedrawn: 4 });
    }
    assert.ok(app.rows().every((row, index) => row === mounted[index]));
    assert.ok(app.sidebar().includes("file-5.ts open"));

    // Laying out a changed row visits its siblings, so no parent may hold thousands of them.
    const groups = app.fileTree.children;
    assert.ok(Math.max(groups.length, ...groups.map((group) => group.children.length)) <= 100);
  });
}

test("app.js: sidebar rows follow every kind of update", () => {
  const files = [
    makeFile("a.js"),
    makeFile("b.js"),
    makeFile("docs/guide.md"),
    makeFile("z.js", false),
  ];
  const app = openReview({ files });
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open", "b.js"]);

  const request = app.open("b.js");
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js", "b.js open loading"]);
  app.loaded(request);
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js", "b.js open"]);
  app.failed(app.open("a.js"));
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed", "b.js"]);

  app.writeNote("file-comment-button", "first");
  app.writeNote("file-comment-button", "second");
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed 2", "b.js"]);
  app.deleteFileComment();
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed 1", "b.js"]);
  app.deleteFileComment();
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed", "b.js"]);

  app.clickButton("toggle-reviewed-button");
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed viewed", "b.js"]);
  app.clickButton("toggle-reviewed-button");
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed", "b.js"]);

  app.writeNote("overall-comment-button", "Looks good");
  app.receive({ type: "working-tree-changed", changedAt: 1 });
  app.sidebar();
  assert.equal(app.summary(), "3 file(s) • 0 comment(s) • overall note • local changes detected");

  app.filter("guide");
  assert.deepEqual(app.sidebar(), ["guide.md"]);
  app.filter("nothing");
  assert.deepEqual(app.sidebar(), []);
  assert.equal(app.emptyMessage(), "No files match nothing.");
  app.filter("");
  app.clickRow("docs");
  assert.deepEqual(app.sidebar(), ["docs", "a.js open failed", "b.js"]);
  app.clickRow("docs");
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed", "b.js"]);

  app.writeNote("file-comment-button", "branch only");
  app.clickButton("scope-all-button");
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open loading", "b.js", "z.js"]);
  app.clickButton("scope-branch-button");
  assert.deepEqual(app.sidebar(), ["docs", "guide.md", "a.js open failed 1", "b.js"]);

  app.clickButton("refresh-review-button");
  app.receive({ ...app.sent.at(-1), type: "review-data", files: files.slice(0, 2), commits: [] });
  assert.deepEqual(app.sidebar(), ["a.js open 1", "b.js"]);
});

test("app.js: a failed file in a commit that survives a refresh loses its error mark", () => {
  const commits = [
    { sha: "c1", shortSha: "c1", subject: "First", kind: "commit" },
    { sha: "c2", shortSha: "c2", subject: "Second", kind: "commit" },
  ];
  const app = openReview({ files: [], commits });
  assert.deepEqual(app.sidebar(), []);
  assert.equal(app.emptyMessage(), "No files in commits.");
  app.receive({ ...app.sent.at(-1), type: "commit-data", files: [makeFile("a.js")] });
  assert.deepEqual(app.sidebar(), ["a.js open loading"]);
  app.failed(app.sent.at(-1));
  assert.deepEqual(app.sidebar(), ["a.js open failed"]);

  app.selectCommit(1);
  app.receive({ ...app.sent.at(-1), type: "commit-data", files: [makeFile("b.js")] });
  assert.deepEqual(app.sidebar(), ["b.js open loading"]);
  app.selectCommit(0);
  assert.deepEqual(app.sidebar(), ["a.js open failed"]);

  app.clickButton("refresh-review-button");
  app.receive({ ...app.sent.at(-1), type: "review-data", files: [], commits });
  assert.deepEqual(app.sidebar(), ["a.js open"]);
});

test("app.js: a slow load that ends after moving on only clears its own loading mark", () => {
  const app = openReview({ files: ["a.js", "b.js", "c.js"].map((path) => makeFile(path)) });
  const slow = app.open("b.js");
  app.loaded(app.open("c.js"));
  assert.deepEqual(app.sidebar(), ["a.js", "b.js loading", "c.js open"]);
  assert.deepEqual(
    app.measure(() => app.loaded(slow)),
    { rowsBuilt: 0, rowsRedrawn: 1 },
  );
  assert.deepEqual(app.sidebar(), ["a.js", "b.js", "c.js open"]);

  const otherScope = app.open("a.js");
  app.clickButton("scope-all-button");
  app.failed(otherScope);
  assert.deepEqual(app.sidebar(), ["a.js open loading", "b.js", "c.js"]);
  app.clickButton("scope-branch-button");
  assert.deepEqual(app.sidebar(), ["a.js open failed", "b.js", "c.js"]);
});

test("app.js: clicking quickly through a long list builds no sidebar rows", () => {
  const app = openReview({ files: manyFiles(3000) });
  const requests = [];
  const cost = app.measure(() => {
    for (let index = 1; index <= 20; index++) requests.push(app.open(`file-${index}.ts`));
  });
  assert.equal(cost.rowsBuilt, 0);
  assert.equal(app.sidebar().filter((row) => row.includes("loading")).length, 20);
  assert.equal(app.measure(() => requests.reverse().forEach(app.loaded)).rowsBuilt, 0);
  assert.deepEqual(
    app.sidebar().filter((row) => /open|loading/.test(row)),
    ["file-20.ts open"],
  );
});

for (const removed of ["src", "src/index.ts"]) {
  for (const reverse of [false, true]) {
    test(`replacing ${removed} keeps both tree entries with the ${reverse ? "child" : "parent"} first`, () => {
      const pair = ["src", "src/index.ts"].map((path) =>
        path === removed
          ? {
              ...makeFile(path),
              worktreeStatus: "deleted",
              gitDiff: { status: "deleted", hasOriginal: true, hasModified: false },
            }
          : addedFile(path),
      );
      const app = openReview({
        files: [makeFile("keep.js"), ...(reverse ? pair.reverse() : pair)],
      });
      assert.deepEqual(app.sidebar(), ["src", "index.ts", "keep.js open", "src"]);
      assert.equal(app.open("index.ts").fileId, "src/index.ts");
      app.rows()[0].dispatch("click");
      assert.deepEqual(app.sidebar(), ["src", "keep.js", "src"]);
      app.rows()[2].dispatch("click");
      assert.equal(app.sent.at(-1).fileId, "src");
      app.rows()[0].dispatch("click");
      assert.deepEqual(app.sidebar(), ["src", "index.ts loading", "keep.js", "src open loading"]);
      app.filter("src");
      assert.deepEqual(app.sidebar().sort(), ["index.ts loading", "src open loading"]);
    });
  }
}
