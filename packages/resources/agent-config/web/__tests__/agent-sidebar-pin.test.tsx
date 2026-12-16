import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { uiComponentsResources } from "@fenix/ui-components/i18n";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { OrgSessionProvider } from "@fenix/web-runtime/contexts/org-session";
import { dispatchConfigChange } from "@fenix/web-runtime/lib/config-events";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { toast } from "sonner";
import agents from "../i18n/locales/zh/agents.json";

const win = initializeHappyDomWindow(new Window({ url: "http://localhost:3000" }));
const globals = globalThis as Record<string, unknown>;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
const { AgentSidebarTree } = await import("../components/agent-panel/agent-sidebar-tree");
const i18n = createInstance();
await i18n.init({ lng: "zh", resources: { zh: { agents, uiComponents: uiComponentsResources.zh } } });

const originalFetch = globalThis.fetch;
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
  mock.restore();
});

const older = "2026-12-01T12:00:00.000Z";
const newer = "2026-12-02T12:00:00.000Z";
const success = (data: unknown) => Response.json({ success: true, data });
const failure = (message: string, code = "SERVER_ERROR") =>
  Response.json({ success: false, error: { code, message } }, { status: 503 });

function listed(sharedPin: string | null = null) {
  return success({
    default_agent: null,
    agents: [
      { id: "z", name: "Z", pinnedAt: null },
      { id: "b", name: "B", pinnedAt: older },
      { id: "a", name: "A", pinnedAt: older },
      { id: "c", name: "C", pinnedAt: sharedPin, scope: { organizationId: "external" }, access: { actions: ["read"] } },
      { id: "system", name: "System", builtIn: true, pinnedAt: newer },
    ],
  });
}

function sidebar(selected = false) {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const select = mock(() => {});
  const toastError = spyOn(toast, "error").mockImplementation(() => "notice");
  spyOn(console, "error").mockImplementation(() => {});
  const reads: Promise<Response>[] = [];
  const writes: Promise<Response>[] = [];
  const requests: string[] = [];
  const requestOrganizations: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const path = String(input);
    if (path.startsWith("/web/")) {
      // 模拟拦截器给没有显式组织的请求注入另一个标签页最后写入的组织。
      requestOrganizations.push(new Headers(init?.headers).get("X-Active-Org-Id") ?? "other-tab");
    }
    requests.push(`${init?.method} ${path}`);
    if (path === "/web/config/agents") return reads.shift() ?? listed();
    if (path.endsWith("/pin")) return writes.shift() ?? success({ pinnedAt: null });
    if (path === "/web/environments") return success([{ id: "env", agent_config_id: "z", instances_count: 2 }]);
    if (path === "/web/environments/env/instances") {
      return success({
        instances: [
          { instance_uid: "i1", name: "First", status: "stopped" },
          { instance_uid: "i2", name: "Second", status: "running" },
        ],
      });
    }
    throw new Error(`Unexpected request ${path}`);
  }) as typeof fetch;

  const render = (organizationId = "org", userId = "user") =>
    act(async () => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <OrgSessionProvider value={{ organizationId, userId, pending: false, isOwner: false }}>
            <AgentSidebarTree
              selectedEnvironmentId={selected ? "env" : null}
              selectedInstanceId={selected ? "i2" : null}
              onSelectInstance={select}
            />
          </OrgSessionProvider>
        </I18nextProvider>,
      );
    });
  const order = () => Array.from(container.querySelectorAll(".agent-tree-card [title]"), (el) => el.textContent);
  function pin(name: string) {
    const button = container.querySelector<HTMLButtonElement>(`button[aria-pressed][aria-label$="${name}"]`);
    if (!button) throw new Error(`Missing pin for ${name}`);
    return button;
  }
  return { render, order, pin, reads, writes, requestOrganizations, requests, select, toastError, container };
}

// 置顶只读共享智能体不创建环境，取消后回到列表自然位置，内置项始终隐藏。
test("pin and unpin use the server timestamp and preserve list order", async () => {
  const h = sidebar();
  await h.render();
  expect(h.order()).toEqual(["A", "B", "Z", "C"]);
  expect(h.container.querySelector('[aria-current="true"]')).toBeNull();
  expect(h.pin("C").getAttribute("aria-label")).toBe("置顶 C");
  h.writes.push(Promise.resolve(success({ pinnedAt: newer })));
  await act(async () => h.pin("C").click());
  expect(h.order()).toEqual(["C", "A", "B", "Z"]);
  expect(h.pin("C").getAttribute("aria-pressed")).toBe("true");
  expect(h.pin("C").getAttribute("aria-label")).toBe("取消置顶 C");
  await act(async () => h.pin("C").click());
  expect(h.order()).toEqual(["A", "B", "Z", "C"]);
  expect(h.select).not.toHaveBeenCalled();
  expect(h.requests.slice(3)).toEqual(["PUT /web/config/agents/c/pin", "DELETE /web/config/agents/c/pin"]);
});

// 不同卡片可并发置顶，响应先后不改变顺序，展开实例及选中项随卡片移动。
test("independent writes move the whole expanded card", async () => {
  const h = sidebar(true);
  await h.render();
  const expand = h.container.querySelectorAll<HTMLButtonElement>('button[title="展开实例"]')[2];
  await act(async () => expand.click());
  const pending = Promise.withResolvers<Response>();
  h.writes.push(pending.promise, Promise.resolve(success({ pinnedAt: newer })));
  await act(async () => h.pin("Z").click());
  expect(h.pin("Z").disabled).toBe(true);
  expect(h.pin("C").disabled).toBe(false);
  await act(async () => h.pin("C").click());
  await act(async () => pending.resolve(success({ pinnedAt: "2026-12-02T01:00:00.000Z" })));
  expect(h.order()).toEqual(["C", "Z", "A", "B"]);
  expect(h.pin("Z").disabled).toBe(false);
  expect(h.container.textContent).toContain("ZSecondFirst");
  expect(Array.from(h.container.querySelectorAll('[aria-current="true"]'), (el) => el.textContent)).toEqual([
    "Z",
    "Second",
  ]);
  expect(h.select).not.toHaveBeenCalled();
});

// 首次读取失败允许重试，后台刷新失败不能清空列表，写失败后保留顺序并允许重试。
test("read failures and write failures recover in place", async () => {
  const h = sidebar();
  h.reads.push(Promise.resolve(failure("无法读取")));
  await h.render();
  const alert = h.container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("无法读取");
  await act(async () => alert?.querySelector("button")?.click());
  h.reads.push(Promise.resolve(failure("刷新失败")));
  await act(async () => dispatchConfigChange("agents"));
  const before = ["A", "B", "Z", "C"];
  expect(h.order()).toEqual(before);
  h.writes.push(Promise.resolve(failure("写入失败")), Promise.resolve(success({ pinnedAt: newer })));
  await act(async () => h.pin("C").click());
  expect(h.order()).toEqual(before);
  expect(JSON.stringify(h.toastError.mock.calls)).toContain("写入失败");
  await act(async () => h.pin("C").click());
  expect(h.order()[0]).toBe("C");
});

// 超时可能发生在服务端提交之后，必须立即重新读取确认，不盲目重发写入。
test("a timed-out write reconciles from the list", async () => {
  const h = sidebar();
  await h.render();
  h.writes.push(Promise.resolve(failure("请求超时", "NETWORK_ERROR")));
  h.reads.push(Promise.resolve(listed(newer)));
  await act(async () => h.pin("C").click());
  expect(h.order()[0]).toBe("C");
  expect(h.requests.filter((r) => r.endsWith("/pin"))).toHaveLength(1);
});

// 在写入前发起的轮询晚到不能抹去有效回执，下一轮仍需按服务端偏好更新。
test("stale polling cannot undo a write or stop subsequent polls", async () => {
  const h = sidebar();
  const timers = spyOn(globalThis, "setTimeout");
  function poll() {
    const polls = timers.mock.calls.filter(([, delay]) => delay === 15_000);
    const callback = polls.at(-1)?.[0];
    if (typeof callback !== "function") throw new Error("Missing polling timer");
    timers.mockClear();
    callback();
  }
  await h.render();
  const late = Promise.withResolvers<Response>();
  h.reads.push(late.promise);
  await act(async () => poll());
  h.writes.push(Promise.resolve(success({ pinnedAt: newer })));
  await act(async () => h.pin("C").click());
  expect(h.order()[0]).toBe("C");
  await act(async () => late.resolve(listed()));
  expect(h.order()[0]).toBe("C");
  await act(async () => poll());
  expect(h.order()[0]).toBe("A");
  expect(h.requests.filter((r) => r === "GET /web/config/agents")).toHaveLength(3);
});

// 切换组织和账号时即刻撤下旧列表，旧请求的回执及错误提示均不能跨身份泄漏。
test("organization and user switches isolate in-flight requests", async () => {
  const h = sidebar();
  await h.render();
  const write = Promise.withResolvers<Response>();
  const read = Promise.withResolvers<Response>();
  h.writes.push(write.promise);
  await act(async () => h.pin("C").click());
  h.reads.push(read.promise);
  await h.render("other");
  expect(h.order()).toEqual([]);
  await h.render("other", "second");
  expect(h.order()).toEqual(["A", "B", "Z", "C"]);
  await act(async () => {
    write.resolve(failure("先前账号写入失败"));
    read.resolve(listed(newer));
  });
  expect(h.order()).toEqual(["A", "B", "Z", "C"]);
  expect(h.toastError).not.toHaveBeenCalled();
});

// 多标签页共享本地存储，列表和个人偏好写入都必须沿用当前侧栏所在组织。
test("sidebar requests keep the organization's identity across tabs", async () => {
  const h = sidebar();
  await h.render("first");
  await act(async () => h.pin("C").click());
  await h.render("second");
  await act(async () => h.pin("A").click());
  expect(h.requestOrganizations).toEqual(["first", "first", "first", "first", "second", "second", "second", "second"]);
});
