import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { AGENTS_NS, agentResources } from "@fenix/agent-config/web/i18n";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { getAdminKey, setAdminKey } from "@fenix/web-runtime/lib/admin-key";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act } from "react";
import type { Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";

const win = initializeHappyDomWindow(new Window({ url: "https://localhost:3000" }));
const globals = globalThis as Record<string, unknown>;
const injected = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  customElements: win.customElements,
  sessionStorage: win.sessionStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const originals = new Map(Object.keys(injected).map((key) => [key, globals[key]]));
Object.assign(globals, injected);

const { createRoot } = await import("react-dom/client");
const { AdminSystemConfigPage } = await import("@fenix/agent-config/web");
const i18n = createInstance();
await i18n.init({
  lng: "zh",
  defaultNS: AGENTS_NS,
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: { zh: { [AGENTS_NS]: agentResources.zh } },
});
const endpoint = "/api/system/config/agent-generation";
const saved = {
  source: "database",
  configured: true,
  hasApiKey: true,
  encryptionReady: true,
  baseUrl: "",
  model: "model-a",
};
const adminKey = crypto.randomUUID();
const apiKey = crypto.randomUUID();
const originalFetch = globalThis.fetch;
const calls: {
  url: string;
  method: string;
  body: unknown;
  authorization: string | null;
  signal?: AbortSignal | null;
}[] = [];
let reply: () => Response | Promise<Response>;
let root: Root;
let host: HTMLDivElement;

function success(data: unknown) {
  return Response.json({ success: true, data });
}
function failure(code: string, status = 400) {
  return Response.json({ error: { code, message: "Request failed" } }, { status });
}

beforeEach(() => {
  setAdminKey(adminKey);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  calls.length = 0;
  reply = () => success(saved);
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      authorization: new Headers(init?.headers).get("authorization"),
      signal: init?.signal,
    });
    return reply();
  }) as typeof fetch;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  win.sessionStorage.clear();
  globalThis.fetch = originalFetch;
});
afterAll(() => {
  for (const [key, value] of originals) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});

async function render() {
  await act(async () => {
    root.render(
      <I18nextProvider i18n={i18n}>
        <AdminSystemConfigPage />
      </I18nextProvider>,
    );
  });
}

function field(name: string) {
  const element = host.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  if (!element) throw new Error(`缺少字段 ${name}`);
  return element;
}

async function fill(name: string, value: string) {
  await act(async () => {
    const input = field(name);
    const set = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    set?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    input.dispatchEvent(new win.Event("focusout", { bubbles: true }) as unknown as Event);
  });
}

function button(label: string) {
  const element = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!element) throw new Error(`缺少操作 ${label}`);
  return element;
}
async function click(label: string) {
  await act(async () => {
    button(label).click();
  });
}

// 读取失败时禁止凭空覆盖已有配置，重试后才允许编辑。
test("系统配置带系统凭据读取，失败后可重试", async () => {
  const pending = Promise.withResolvers<Response>();
  reply = () => pending.promise;
  await render();
  expect(host.querySelector('[role="status"]')?.textContent).toContain("读取");
  expect(host.querySelector("input")).toBeNull();
  await act(async () => pending.resolve(failure("CONFIG_ERROR", 500)));
  expect(calls[0]).toMatchObject({ url: endpoint, method: "GET", authorization: `Bearer ${adminKey}` });
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelector("input")).toBeNull();
  reply = () => success(saved);
  await click("重试");
  expect(field("model").value).toBe(saved.model);
  expect(field("apiKey").value).toBe("");
  expect(host.textContent).toContain("后台配置");
});

// 系统密钥失效后退回统一解锁门，不能继续操作。
test("401 清除管理密钥并要求重新解锁", async () => {
  reply = () => failure("UNAUTHORIZED", 401);
  await render();
  expect(getAdminKey()).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("系统");
  expect(host.querySelector('input[name="model"]')).toBeNull();
});

// 无配置时先校验模型和密钥，空地址明确指向默认服务。
test("首次保存要求模型和密钥，成功更新状态并清空密钥", async () => {
  reply = () => success({ ...saved, source: "none", configured: false, hasApiKey: false, model: "" });
  await render();
  expect(host.textContent).toContain("未配置");
  expect(host.textContent).toContain("https://api.openai.com/v1");
  await click("保存配置");
  expect(field("model").getAttribute("aria-invalid")).toBe("true");
  expect(field("apiKey").getAttribute("aria-invalid")).toBe("true");
  expect(calls).toHaveLength(1);
  await fill("model", " model-a ");
  await fill("apiKey", apiKey);
  reply = () => success(saved);
  await click("保存配置");
  expect(calls[1]).toMatchObject({ url: endpoint, method: "PUT", body: { model: saved.model, apiKey, baseUrl: "" } });
  expect(field("apiKey").value).toBe("");
  expect(host.textContent).toContain("后台配置");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("已保存");
  await fill("model", "model-b");
  await click("保存配置");
  expect(calls[2].body).toEqual({ model: "model-b", baseUrl: "" });
  expect(calls.every((call) => call.authorization === `Bearer ${adminKey}`)).toBe(true);
});

// 迁入后台前禁止以环境变量中的密钥发送候选请求。
test("旧环境变量显示弃用提示，迁入前测试和保存都需要新密钥", async () => {
  reply = () => success({ ...saved, source: "environment" });
  await render();
  expect(host.textContent).toContain("旧环境变量");
  expect(host.textContent).toContain("【已弃用】");
  expect(field("apiKey").value).toBe("");
  await click("测试连接");
  await click("保存配置");
  expect(field("apiKey").getAttribute("aria-invalid")).toBe("true");
  expect(calls).toHaveLength(1);
});

// 读到了损坏的记录时允许整组修复，必须重新输入密钥。
test("损坏的后台配置不能保留旧密钥", async () => {
  reply = () => success({ ...saved, configured: false });
  await render();
  expect(host.textContent).toContain("重新填写");
  await click("保存配置");
  expect(calls).toHaveLength(1);
  await fill("apiKey", apiKey);
  reply = () => success(saved);
  await click("保存配置");
  expect(calls[1].body).toEqual({ model: saved.model, apiKey, baseUrl: "" });
});

// 禁止包含凭据、查询参数和片段的地址，也不能在切换目标时复用密钥。
test("非法地址无法提交，换地址后测试和保存都需要新密钥", async () => {
  await render();
  for (const bad of ["file:///v1", "https://user@host.test/v1", "https://host.test/v1?q", "https://host.test/v1#x"]) {
    await fill("baseUrl", bad);
    await click("测试连接");
    expect(field("baseUrl").getAttribute("aria-invalid")).toBe("true");
  }
  const baseUrl = "https://host.test/v1";
  await fill("baseUrl", baseUrl);
  await click("测试连接");
  await click("保存配置");
  expect(field("apiKey").getAttribute("aria-invalid")).toBe("true");
  expect(calls).toHaveLength(1);
  await fill("apiKey", apiKey);
  reply = () => success({ ok: true });
  await click("测试连接");
  expect(calls[1]).toMatchObject({
    url: `${endpoint}/test`,
    method: "POST",
    body: { baseUrl, apiKey, model: saved.model },
  });
});

// 避免重复调用产生费用，禁止在测试期间保存，编辑后丢弃旧结果。
test("测试连接仅发一次探测，使用最新表单且不保存", async () => {
  await render();
  expect(host.textContent).toContain("费用");
  await fill("model", "model-b");
  const pending = Promise.withResolvers<Response>();
  reply = () => pending.promise;
  await click("测试连接");
  expect(button("保存配置").disabled).toBe(true);
  expect(calls[1]).toMatchObject({ url: `${endpoint}/test`, method: "POST" });
  expect(calls[1].body).toEqual({ model: "model-b", baseUrl: "" });
  await act(async () => pending.resolve(success({ ok: true })));
  expect(host.querySelector('[role="status"]')?.textContent).toContain("连接成功");
  await fill("model", "model-c");
  expect(host.textContent).not.toContain("连接成功");
  expect(calls).toHaveLength(2);
});

// 认证、限流或输出异常不能误清系统密钥，失败允许保留表单重试。
test("模型错误按分类提示，保存失败保留草稿并可重试", async () => {
  await render();
  await fill("apiKey", apiKey);
  for (const [code, hint] of [
    ["AUTH_ERROR", "API Key"],
    ["RATE_LIMIT", "稍后"],
    ["PARSE_ERROR", "JSON"],
    ["TIMEOUT", "超时"],
    ["CONNECTION_ERROR", "网络"],
    ["API_ERROR", "模型名称"],
    ["INVALID_CONFIG", "无效"],
    ["API_KEY_REQUIRED", "刷新"],
  ]) {
    reply = () => failure(code, 502);
    await click("测试连接");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(hint);
    expect(getAdminKey()).toBe(adminKey);
  }
  reply = () => failure("CONFIG_ERROR", 500);
  await click("保存配置");
  expect(field("apiKey").value).toBe(apiKey);
  const pending = Promise.withResolvers<Response>();
  reply = () => pending.promise;
  await click("保存配置");
  expect(button("测试连接").disabled).toBe(true);
  await act(async () => pending.resolve(success(saved)));
  expect(field("apiKey").value).toBe("");
});

// 未启用加密存储不影响管理员用新密钥验证连接。
test("缺少部署密钥时说明处理方法并禁用保存", async () => {
  reply = () => success({ ...saved, source: "environment", encryptionReady: false });
  await render();
  expect(host.textContent).toContain("RCS_SYSTEM_CONFIG_ENCRYPTION_KEY");
  expect(button("保存配置").disabled).toBe(true);
  await fill("apiKey", apiKey);
  reply = () => success({ ok: true });
  await click("测试连接");
  expect(calls[1].method).toBe("POST");
});

// 无效输入改回原地址时恢复密钥复用，避免继续显示过期的校验错误。
test("更正地址后更新目标提示并撤销过期的必填错误", async () => {
  await render();
  await fill("baseUrl", "invalid");
  await click("测试连接");
  await fill("baseUrl", "https://host.test/v1");
  expect(host.textContent).toContain("https://host.test/v1");
  await fill("baseUrl", "");
  expect(field("baseUrl").getAttribute("aria-invalid")).toBe("false");
  expect(field("apiKey").getAttribute("aria-invalid")).toBe("false");
});

// 服务端以存储的规范化地址绑定密钥，空配置与显式填写的地址是两个值。
test("从空地址改为显式地址时需要明确提供密钥", async () => {
  await render();
  await fill("baseUrl", "https://api.openai.com/v1");
  await click("测试连接");
  expect(calls).toHaveLength(1);
  expect(field("apiKey").getAttribute("aria-invalid")).toBe("true");
});

// 路由离开时中止在途探测，迟到的鉴权失败不得清除其他页面的系统凭据。
test("离开页面会取消测试连接", async () => {
  await render();
  const pending = Promise.withResolvers<Response>();
  reply = () => pending.promise;
  await click("测试连接");
  expect(calls[1].signal?.aborted).toBe(false);
  await act(async () => root.render(null));
  expect(calls[1].signal?.aborted).toBe(true);
  await act(async () => pending.resolve(failure("UNAUTHORIZED", 401)));
  expect(getAdminKey()).toBe(adminKey);
});

// 编辑目标地址应清空未保存的凭据，避免把上一次试连的密钥发送给另一个服务。
test("试连后切换基址必须重新填写草稿密钥", async () => {
  await render();
  await fill("apiKey", apiKey);
  reply = () => success({ ok: true });
  await click("测试连接");
  await fill("baseUrl", "https://other.example/v1");
  expect(field("apiKey").value).toBe("");
  await click("测试连接");
  expect(calls).toHaveLength(2);
});
