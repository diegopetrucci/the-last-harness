import assert from "node:assert/strict";
import * as path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import {
  initTheme,
  ToolExecutionComponent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  Text,
  TuiAltScreen,
  TuiMainScreen,
  type Terminal,
} from "@earendil-works/pi-tui";
import { createInteractiveTuiReference } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js";
import registerSubagentExtension from "../../src/extension/index.ts";
import { SUBAGENT_CHILD_ENV } from "../../src/runs/shared/pi-args.ts";
import { SUBAGENT_LIVE_DETAIL_SHORTCUT } from "../../src/shared/subagent-shortcuts.ts";
import { firstRunningGlyph, stripTerminalSequences } from "../support/render-widget-fixtures.ts";

const TICKS = 20;
const SHORT_TASK = 3;
const TALL_TASK = 60;

class FakeTerminal implements Terminal {
  columns = 100;
  rows = 30;
  readonly kittyProtocolActive = false;
  start() {}
  stop() {}
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}

type Handler = (event: { type: string }, ctx: unknown) => void | Promise<void>;

function result(status: "running" | "completed", agents: string[], taskRows: number, tools = 1) {
  const task = Array.from({ length: taskRows }, (_, row) => `task row ${row}`).join("\n");
  return {
    content: [{ type: "text", text: status }],
    details: {
      mode: agents.length > 1 ? "parallel" : "single",
      totalSteps: agents.length,
      results: agents.map((agent, index) => ({
        agent,
        task,
        exitCode: 0,
        messages: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        progress: {
          index,
          agent,
          status,
          task,
          recentTools: [],
          recentOutput: [],
          toolCount: tools,
          tokens: 0,
          durationMs: 0,
        },
      })),
    },
    isError: false,
  };
}

let closeSession = async (): Promise<void> => {};

/** One awaited call at the end of a transcript, drawn by Pi's own renderer and tool row. */
async function openSession(agents: string[], taskRows: number) {
  delete process.env[SUBAGENT_CHILD_ENV];
  process.env.PI_CODING_AGENT_DIR ??= path.join(process.env.PI_SUBAGENTS_TEMP_ROOT!, "agent");
  initTheme("dark");
  const terminal = new FakeTerminal();
  const main = new TuiMainScreen(terminal);
  let renderer: TuiMainScreen | TuiAltScreen = main;
  const tui = createInteractiveTuiReference(() => renderer);
  const chat = new Container();
  chat.addChild(new Text(Array.from({ length: 100 }, (_, row) => `chat ${row}`).join("\n"), 0, 0));
  main.addChild(chat);
  main.addChild(new Text("prompt\nfooter", 0, 0));

  const handlers = new Map<string, Handler[]>();
  let tool: ToolDefinition | undefined;
  let toggleLiveDetail = (_ctx: unknown): void => {};
  const pi = {
    events: { on: () => () => {}, emit() {} },
    on: (type: string, handler: Handler) =>
      handlers.set(type, [...(handlers.get(type) ?? []), handler]),
    registerTool(definition: ToolDefinition) {
      if (definition.name === "subagent") tool = definition;
    },
    registerShortcut(key: string, definition: { handler: typeof toggleLiveDetail }) {
      if (key === SUBAGENT_LIVE_DETAIL_SHORTCUT) toggleLiveDetail = definition.handler;
    },
    registerCommand() {},
    registerMessageRenderer() {},
    sendMessage() {},
  };
  registerSubagentExtension(pi as never);
  const widgets: unknown[] = [];
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    ui: {
      setWidget(_key: string, content: unknown) {
        widgets.push(typeof content === "function" ? content(tui) : content);
      },
    },
    sessionManager: {
      getSessionId: () => "offscreen-spinner",
      getSessionFile: () => null,
      getEntries: () => [],
    },
    modelRegistry: { getAvailable: () => [] },
  };
  const emit = async (type: string) => {
    for (const handler of handlers.get(type) ?? []) await handler({ type }, ctx);
  };
  await emit("session_start");
  mock.timers.enable({ apis: ["setInterval"] });
  closeSession = async () => {
    mock.timers.reset();
    await emit("session_shutdown");
    main.stop();
  };

  const card = new ToolExecutionComponent("subagent", "call", {}, {}, tool, tui, process.cwd());
  chat.addChild(card);
  const update = async (next: ReturnType<typeof result>) => {
    card.updateResult(next, next.details.results[0]!.progress.status === "running");
    await Promise.resolve();
    main.renderNow();
  };
  await update(result("running", agents, taskRows));
  main.start();
  main.renderNow();

  const visibleSpinners = () => {
    const { previousLines, previousViewportTop } = main.captureRenderState();
    return previousLines
      .slice(previousViewportTop)
      .map((line) => firstRunningGlyph(stripTerminalSequences(line)))
      .filter(Boolean);
  };
  return {
    card,
    widgets,
    update,
    toggleLiveDetail() {
      toggleLiveDetail(ctx);
      main.renderNow();
    },
    resize(rows: number) {
      terminal.rows = rows;
      main.renderNow();
    },
    useFullscreen() {
      renderer = new TuiAltScreen(terminal);
    },
    header: () => firstRunningGlyph(stripTerminalSequences(card.render(100).join("\n"))),
    transcript: () => main.captureRenderState().previousLines.join("\n"),
    /** Runs the spinner timer and reports what it did to the terminal. */
    animate() {
      const fullRedrawsBefore = main.fullRedraws;
      let previous = visibleSpinners();
      let stillFrames = 0;
      for (let tick = 0; tick < TICKS; tick += 1) {
        mock.timers.tick(80);
        main.renderNow();
        const current = visibleSpinners();
        assert.equal(current.length, previous.length, "a spinner row entered or left the screen");
        if (current.some((glyph, row) => glyph === previous[row])) stillFrames += 1;
        previous = current;
      }
      return {
        fullRedraws: main.fullRedraws - fullRedrawsBefore,
        visibleSpinners: previous.length,
        stillFrames,
      };
    },
  };
}

describe("awaited result spinner above the screen in regular mode", () => {
  afterEach(() => closeSession());

  it("does not redraw the transcript for an expanded card taller than the screen", async () => {
    const session = await openSession(["worker"], TALL_TASK);
    session.toggleLiveDetail();
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 0, stillFrames: 0 });
  });

  it("keeps the on-screen agents of a parallel card animated", async () => {
    const session = await openSession(["worker", "reviewer"], 15);
    session.toggleLiveDetail();
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 1, stillFrames: 0 });
  });

  it("animates an expanded card exactly while its spinner row is on screen", async () => {
    const session = await openSession(["worker"], SHORT_TASK);
    session.toggleLiveDetail();
    const visible = [];
    for (let taskRows = SHORT_TASK; taskRows <= 30; taskRows += 1) {
      await session.update(result("running", ["worker"], taskRows));
      const { fullRedraws, visibleSpinners, stillFrames } = session.animate();
      assert.deepEqual(
        { taskRows, fullRedraws, stillFrames },
        { taskRows, fullRedraws: 0, stillFrames: 0 },
      );
      visible.push(visibleSpinners);
    }
    assert.match(visible.join(""), /^1+0+$/);
  });

  it("keeps collapsed cards animated, also after toggling a tall card", async () => {
    const session = await openSession(["worker"], TALL_TASK);
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 1, stillFrames: 0 });
    session.toggleLiveDetail();
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 0, stillFrames: 0 });
    session.toggleLiveDetail();
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 1, stillFrames: 0 });
  });

  it("follows the spinner on and off the screen when the terminal is resized", async () => {
    const session = await openSession(["worker"], TALL_TASK);
    session.toggleLiveDetail();
    session.animate();
    session.resize(100);
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 1, stillFrames: 0 });
    session.resize(30);
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 0, stillFrames: 0 });
  });

  it("still shows progress on a row above the screen", async () => {
    const session = await openSession(["worker"], TALL_TASK);
    session.toggleLiveDetail();
    session.animate();
    assert.match(session.transcript(), /worker.* \| 1 tools/);
    await session.update(result("running", ["worker"], TALL_TASK, 7));
    assert.match(session.transcript(), /worker.* \| 7 tools/);
    assert.deepEqual(session.animate(), { fullRedraws: 0, visibleSpinners: 0, stillFrames: 0 });
  });

  it("leaves fullscreen mode animated above the screen, also after a mid-run switch", async () => {
    const session = await openSession(["worker"], TALL_TASK);
    session.toggleLiveDetail();
    session.animate();
    session.useFullscreen();
    let previous = session.header();
    for (let tick = 0; tick < TICKS; tick += 1) {
      mock.timers.tick(80);
      const current = session.header();
      assert.notEqual(current, previous);
      previous = current;
    }
  });

  it("stops the timer when the run finishes with its spinner above the screen", async () => {
    const session = await openSession(["worker"], TALL_TASK);
    session.toggleLiveDetail();
    session.animate();
    const invalidate = mock.method(session.card, "invalidate");
    mock.timers.tick(80);
    assert.equal(invalidate.mock.callCount(), 1);
    await session.update(result("completed", ["worker"], TALL_TASK));
    mock.timers.tick(80 * TICKS);
    assert.equal(invalidate.mock.callCount(), 1);
  });

  it("leaves no widget behind after reading the TUI at session start", async () => {
    const session = await openSession(["worker"], SHORT_TASK);
    assert.equal(session.widgets.at(-1), undefined);
  });
});
