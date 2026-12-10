// packages/agent-runtime/web/__tests__/chat-panel-render-body.test.tsx
// ChatPanel 实例级正文插槽覆盖：面板 props 必须优先于 hostPorts 的全局默认。

import { afterEach, expect, spyOn, test } from "bun:test";
import type { ChatBodyRenderer } from "@fenix/ui-components/chat/types";
import { UI_COMPONENTS_NS, uiComponentsResources } from "@fenix/ui-components/i18n";
import { createInstance } from "i18next";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ChatPanel } from "../agent-panel/ChatPanel";
import { AGENT_CHAT_NS, agentChatResources } from "../i18n";
import {
  FakeWebSocket,
  installFakeWebSocket,
  restoreFakeWebSocket,
  runtimeGlobal,
  win,
} from "./helpers/chat-panel-runtime-fixture";

afterEach(restoreFakeWebSocket);

// 面板实例覆盖优先于宿主默认：两块正文同时注入时只渲染面板的那一块。
test("ChatPanel 的 renderBody 覆盖 hostPorts.renderBody", async () => {
  installFakeWebSocket();
  runtimeGlobal.ResizeObserver = win.ResizeObserver;
  runtimeGlobal.getComputedStyle = win.getComputedStyle.bind(win);
  runtimeGlobal.requestAnimationFrame = win.requestAnimationFrame.bind(win);
  runtimeGlobal.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
  runtimeGlobal.HTMLElement = win.HTMLElement;

  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
  });
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true, data: { spaces: [] } }));
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    initAsync: false,
    resources: {
      en: { [AGENT_CHAT_NS]: agentChatResources.en, [UI_COMPONENTS_NS]: uiComponentsResources.en },
    },
  });

  const hostRenderer: ChatBodyRenderer = () => <div data-testid="host-body">host</div>;
  const panelRenderer: ChatBodyRenderer = () => <div data-testid="panel-body">panel</div>;
  const container = win.document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(async () => {
      root.render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ChatPanel, {
            agentId: "env-1",
            sessionId: "inst-1",
            renderBody: panelRenderer,
            hostPorts: {
              authState: "ready",
              userId: "user-1",
              usePeriTaskViews: () => ({ state: { tasks: [], loaded: true } }),
              renderBody: hostRenderer,
            },
          }),
        ),
      );
    });

    // 连接建立后面板才渲染 ACPMain；正文插槽随 ChatView 一起出现。
    act(() => {
      for (const socket of FakeWebSocket.instances) socket.open();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-testid="panel-body"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="host-body"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    fetch.mockRestore();
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
