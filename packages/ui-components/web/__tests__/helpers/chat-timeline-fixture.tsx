import { mock } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ChatInterface } from "../../chat/shell/ChatInterface";
import type {
  ChatInterfaceProps,
  ChatTimelineRenderContext,
  ChatTimelineRenderer,
} from "../../chat/shell/chat-interface-types";
import type { SessionStateSnapshot, ThreadEntry } from "../../chat/types";
import en from "../../i18n/locales/en/uiComponents.json";
import { UI_COMPONENTS_NS } from "../../i18n/namespace";

const win = initializeHappyDomWindow(new Window());
function installTimelineWindow() {
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    FileReader: win.FileReader,
    ResizeObserver: win.ResizeObserver,
    MutationObserver: win.MutationObserver,
    customElements: win.customElements,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  }))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
installTimelineWindow();

const i18n = createInstance();
await i18n.init({
  lng: "en",
  initAsync: false,
  defaultNS: UI_COMPONENTS_NS,
  resources: { en: { [UI_COMPONENTS_NS]: en } },
});
const answer = "Answer 🐱";
const openUI =
  '\n\n```openui\nroot = Stack([Button("Interactive button", @OpenUrl("https://example.test/secret"), "secondary")])\n```';
const state: SessionStateSnapshot = {
  sessionStatus: "ready",
  status: "idle",
  loading: null,
  canCancel: false,
  acpSessionId: "ses_timeline",
  pendingQuestions: new Map(),
  structuredMessages: [
    { type: "user_message", id: "u", turnId: "t", content: "Visible question", ts: 0, seq: 0 },
    {
      type: "assistant_message",
      id: "a",
      turnId: "t",
      chunks: [{ type: "message", text: answer + openUI }],
      ts: 0,
      seq: 1,
    },
  ],
};
const fileEntry: ThreadEntry = {
  type: "tool_call",
  toolCall: { id: "tool", turnId: "t", title: "write", status: "complete", rawInput: { file_path: "user/note.txt" } },
};
const entries: ThreadEntry[] = [
  { type: "user_message", id: "u", turnId: "t", content: "Visible question" },
  { type: "assistant_message", id: "a", turnId: "t", chunks: [{ type: "message", text: answer + openUI }] },
  fileEntry,
];
const projectEntries = () => entries;
const onSendPrompt = mock(async () => {});
const nop = () => {};
const createSession = () => null;
let root: Root;
let container: HTMLElement;
let context: ChatTimelineRenderContext;

/** 挂载独立时间线容器；各套件自己注册生命周期。 */
export function mountTimeline() {
  installTimelineWindow();
  const host = win.document.createElement("div");
  win.document.body.append(host);
  container = host as unknown as HTMLElement;
  root = createRoot(container, { onCaughtError: nop });
  onSendPrompt.mockClear();
}

/** 释放时间线、探测任务和容器。 */
export function unmountTimeline() {
  act(() => root.unmount());
  container.remove();
}

function show(props: Partial<ChatInterfaceProps> = {}) {
  root.render(
    <I18nextProvider i18n={i18n}>
      <ChatInterface
        agentId="env_timeline"
        rcsSessionId="rcs_timeline"
        historyScopeKey="epoch-1"
        sessionState={state}
        onSendPrompt={onSendPrompt}
        onCancel={nop}
        onCreateSession={createSession}
        onRespondPermission={nop}
        onRespondQuestion={nop}
        availableCommands={[]}
        availableModes={[]}
        currentModeId={null}
        onSetMode={nop}
        supportsModeSelection={false}
        supportsImages={false}
        modelName={undefined}
        projectEntries={projectEntries}
        timelineAccessScope="fixture-scope"
        {...props}
      />
    </I18nextProvider>,
  );
}

export function captureTimeline(next: ChatTimelineRenderContext) {
  context = next;
}

const renderer: ChatTimelineRenderer = (next) => {
  captureTimeline(next);
  return next.turns.map((turn) => (
    <section key={turn.turnKey} data-turn-id={turn.turnKey}>
      {turn.visibleResult.text}
    </section>
  ));
};
const renderDefault: ChatTimelineRenderer = (next) => next.renderDefault();
const log = () => container.querySelector('[role="log"]');
const textarea = () => container.querySelector("textarea");
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export {
  answer,
  container,
  context,
  entries,
  fileEntry,
  later,
  log,
  nop,
  onSendPrompt,
  renderDefault,
  renderer,
  show,
  state,
  textarea,
  win,
};
