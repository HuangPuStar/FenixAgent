// packages/agent-runtime/web/__tests__/chat-panel-render-body.test.tsx
// ChatPanel 实例级正文插槽覆盖：面板 props 必须优先于 hostPorts 的全局默认。

import { afterEach, expect, spyOn, test } from "bun:test";
import { createDeterministicRcsSessionId } from "@fenix/chat-channel";
import type { ChatBodyRenderer } from "@fenix/ui-components/chat/types";
import { UI_COMPONENTS_NS, uiComponentsResources } from "@fenix/ui-components/i18n";
import { createInstance } from "i18next";
import { act, createElement, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import * as Y from "yjs";
import { ChatPanel } from "../agent-panel/ChatPanel";
import { AGENT_CHAT_NS, agentChatResources } from "../i18n";
import { replaceDocHubUpdate } from "../yjs/doc-hub";
import {
  FakeWebSocket,
  installFakeWebSocket,
  restoreFakeWebSocket,
  runtimeGlobal,
  win,
} from "./helpers/chat-panel-runtime-fixture";

afterEach(restoreFakeWebSocket);

async function withPanel(panelRenderer: ChatBodyRenderer, check: (container: HTMLElement) => Promise<void>) {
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

    await check(container as unknown as HTMLElement);
  } finally {
    act(() => root.unmount());
    fetch.mockRestore();
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

// 面板实例覆盖优先于宿主默认：两块正文同时注入时只渲染面板的那一块。
test("ChatPanel 的 renderBody 覆盖 hostPorts.renderBody", async () => {
  await withPanel(
    () => <div data-testid="panel-body">panel</div>,
    async (container) => {
      expect(container.querySelector('[data-testid="panel-body"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="host-body"]')).toBeNull();
    },
  );
});

// 成对替换 Doc 后，新正文的首个已提交快照也必须属于新会话，否则局部状态会保留上一会话数据。
test("ChatPanel 仅在快照绑定当前换代键后挂载自定义正文", async () => {
  const frames: Array<{ scope: string | null; current?: string; initial?: string }> = [];
  const renderer: ChatBodyRenderer = ({ sessionState, historyScopeKey }) => {
    const current = sessionState?.acpSessionId;
    const [initial] = useState(current);
    useLayoutEffect(() => {
      frames.push({ scope: historyScopeKey, current, initial });
    });
    return null;
  };
  await withPanel(renderer, async () => {
    const key = createDeterministicRcsSessionId("env-1", "user-1", "inst-1");
    for (const id of ["ses-A", "ses-B"]) {
      const doc = new Y.Doc();
      const session = new Y.Map<string>();
      doc.getMap("root").set("session", session);
      doc.getMap("root").set("agent", new Y.Map([["capabilities", new Y.Map([["loadSession", true]])]]));
      session.set("sessionId", id);
      session.set("status", "ready");
      session.set("replayState", "complete");
      const previous = frames.at(-1)?.scope;
      frames.length = 0;
      await act(async () => {
        replaceDocHubUpdate(key, `chat:${key}`, id, Y.encodeStateAsUpdate(new Y.Doc()));
        replaceDocHubUpdate(key, `session:${key}`, id, Y.encodeStateAsUpdate(doc));
      });
      const scope = frames.at(-1)?.scope;
      expect(scope).toBeTruthy();
      expect(scope).not.toBe(previous);
      for (const frame of frames) expect(frame).toEqual({ scope, current: id, initial: id });
    }
  });
});
