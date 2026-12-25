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

// The editor never finishes loading here: the sidebar does not wait for it.
function openReview({ files, commits = [] }) {
  const elements = new Map();
  const sent = [];
  let buttonsCreated = 0;
  const document = {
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
    addEventListener() {},
    removeEventListener() {},
  };
  document.getElementById("annotate-git-diff-data").textContent = JSON.stringify({
    repoRoot: "/repo",
    files,
    commits,
  });
  const context = vm.createContext({
    document,
    Blob,
    glimpse: { send: (message) => sent.push(message) },
    require: Object.assign(() => {}, { config() {} }),
    addEventListener() {},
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
    writeNote: (buttonId, note) => {
      byId(buttonId).dispatch("click");
      const popover = document.body.children.at(-1);
      popover.querySelector("#review-popover-text").value = note;
      popover.querySelector("#review-popover-save").dispatch("click");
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
