import { spyOn } from "bun:test";
import { createDeterministicRcsSessionId, encodeYjsUpdateFrame } from "@fenix/chat-channel";
import { UI_COMPONENTS_NS, uiComponentsResources } from "@fenix/ui-components/i18n";
import { ChatPageVisibleContext } from "@fenix/web-runtime/hooks/use-page-visible";
import { createInstance } from "i18next";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import * as Y from "yjs";
import { ChatPanel } from "../../agent-panel/ChatPanel";
import { AGENT_CHAT_NS, agentChatResources } from "../../i18n";
import type { ChatTimelineRenderer } from "../../index";
import { type FakeWebSocket, installFakeWebSocket, legacySockets, win } from "./chat-panel-runtime-fixture";

/** 使用真实面板和真实帧，覆盖卡片选择、历史消息与发送入口。 */
export async function renderPanel(renderTimeline?: ChatTimelineRenderer, initialScope?: string) {
  installFakeWebSocket();
  const globals = globalThis as Record<string, unknown>;
  globals.getComputedStyle = win.getComputedStyle.bind(win);
  globals.ResizeObserver = win.ResizeObserver;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: win.localStorage });
  win.localStorage.setItem("active_org_id", "org-notices");
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    initAsync: false,
    resources: { en: { [AGENT_CHAT_NS]: agentChatResources.en, [UI_COMPONENTS_NS]: uiComponentsResources.en } },
  });
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true, data: { spaces: [] } }));
  const container = win.document.createElement("div");
  win.document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  const paint = (visible = true, timelineAccessScope = initialScope) =>
    act(async () =>
      root.render(
        createElement(
          ChatPageVisibleContext.Provider,
          { value: visible },
          createElement(
            I18nextProvider,
            { i18n },
            createElement(ChatPanel, {
              agentId: "env-notices",
              sessionId: "inst-notices",
              hideSidebar: true,
              hostPorts: {
                authState: "ready",
                renderTimeline,
                timelineAccessScope,
                userId: "user-notices",
                usePeriTaskViews: () => ({ state: { tasks: [], loaded: true } }),
              },
            }),
          ),
        ),
      ),
    );
  await paint();
  const socket = legacySockets()[0]!;
  const key = createDeterministicRcsSessionId("env-notices", "user-notices", "inst-notices");
  act(() => socket.open());
  const receive = (frame: Record<string, unknown>) =>
    act(() => socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent));
  return {
    container,
    socket,
    key,
    receive,
    paint,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
      fetch.mockRestore();
      win.localStorage.clear();
      if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    },
  };
}

/** 将内存文档投递到旧通道，不绕过 runtime 的快照读取路径。 */
export function update(socket: FakeWebSocket, name: string, doc: Y.Doc) {
  act(() =>
    socket.onmessage?.({ data: encodeYjsUpdateFrame(name, "notices-g1", Y.encodeStateAsUpdate(doc)) } as MessageEvent),
  );
}
