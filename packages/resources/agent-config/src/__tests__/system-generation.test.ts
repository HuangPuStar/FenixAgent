import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createSystemGenerationFacade } from "../server/facades/system-generation-facade";
import { generateAgentConfig } from "../server/services/agent-generation";
import { generationFailure } from "../server/services/generation-error";

function setup() {
  let rows: Record<string, string> = {};
  const encryptionKey = randomBytes(16).toString("hex");
  const facade = createSystemGenerationFacade(
    {
      read: async () => rows,
      replace: async (encode) => {
        rows = encode(rows);
        return rows;
      },
    },
    () => ({ systemConfigEncryptionKey: encryptionKey, hiddenSidebarTabs: "" }),
  );
  return { facade, rows: () => rows };
}

function upstream(handle: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handle });
  return { baseUrl: `${server.url.origin}/v1`, [Symbol.dispose]: () => server.stop(true) };
}
function completion(content: string) {
  return Response.json({ choices: [{ message: { content } }] });
}

// 固定输入试连不写库，更新后立即使用新配置，同一模型只能推荐当前调用者可见的技能。
test("test is ephemeral and generation respects the visible skill set", async () => {
  const { facade, rows } = setup();
  const calls: string[] = [];
  const apiKey = crypto.randomUUID();
  using endpoint = upstream(async (req) => {
    expect(req.headers.get("authorization")).toBe(`Bearer ${apiKey}`);
    calls.push(await req.text());
    return completion(JSON.stringify({ name: "助手", systemPrompt: "回答", skills: ["Alpha", "Beta"] }));
  });
  const input = { apiKey, baseUrl: endpoint.baseUrl, model: "first" };
  await facade.test(input);
  expect(rows()).toEqual({});
  expect(calls[0]).not.toContain("Alpha");
  const view = await facade.save(input);
  expect(JSON.stringify(view)).not.toContain(apiKey);
  const before = await facade.resolve();
  await facade.save({ model: "second", baseUrl: input.baseUrl });
  const after = await facade.resolve();
  for (const [credentials, name] of [
    [before, "Alpha"],
    [after, "Beta"],
  ] as const) {
    const skills = [{ id: crypto.randomUUID(), name, description: "visible" }];
    const generated = await generateAgentConfig({ prompt: "需求", skills, credentials });
    expect(generated.skills).toEqual(skills);
  }
  expect(JSON.parse(calls[1]).model).toBe("first");
  expect(JSON.parse(calls[2]).model).toBe("second");
  expect(calls[2]).not.toContain("Alpha");
});

// 上游可能把凭据拼入错误或输出，重定向不得把认证信息传给其他地址。
test("upstream failures are sanitized and redirects are not followed", async () => {
  const { facade } = setup();
  const apiKey = crypto.randomUUID();
  let calls = 0;
  using target = upstream(() => {
    calls++;
    return completion("{}");
  });
  for (const [status, expected] of [
    [401, "AUTH_ERROR"],
    [429, "RATE_LIMIT"],
    [500, "API_ERROR"],
    [307, "CONNECTION_ERROR"],
    [200, "PARSE_ERROR"],
  ] as const) {
    using endpoint = upstream(() =>
      status === 200
        ? completion(apiKey)
        : Response.json({ error: { message: apiKey } }, { status, headers: { location: target.baseUrl } }),
    );
    try {
      await facade.test({ model: "probe", baseUrl: endpoint.baseUrl, apiKey });
      throw new Error("unexpected success");
    } catch (error) {
      const failure = generationFailure(error, "test");
      expect(failure.code).toBe(expected);
      expect(JSON.stringify(failure)).not.toContain(apiKey);
    }
  }
  expect(calls).toBe(0);
});

// 独立服务的凭据不能被 SDK 自动读取的旧环境请求头覆盖。
test("generation never forwards ambient custom headers", async () => {
  const before = process.env.OPENAI_CUSTOM_HEADERS;
  const apiKey = crypto.randomUUID();
  let headers: Headers | undefined;
  using endpoint = upstream((request) => {
    headers = request.headers;
    return completion('{"ok":true}');
  });
  try {
    process.env.OPENAI_CUSTOM_HEADERS = `Authorization: Bearer ${crypto.randomUUID()}\nX-Test-Credential: ${crypto.randomUUID()}`;
    await setup().facade.test({ apiKey, baseUrl: endpoint.baseUrl, model: "probe" });
    expect(headers?.has("x-test-credential")).toBe(false);
    expect(headers?.get("authorization")).toBe(`Bearer ${apiKey}`);
  } finally {
    if (before === undefined) delete process.env.OPENAI_CUSTOM_HEADERS;
    else process.env.OPENAI_CUSTOM_HEADERS = before;
  }
});

// 解析后检查真实输出字段，防止 JSON 转义绕过凭据检查，也不误判协议字段名。
test("generation rejects escaped credential echoes in returned text", async () => {
  const apiKey = crypto.randomUUID();
  const content = JSON.stringify({ name: "助手", systemPrompt: apiKey }).replaceAll("-", "\\u002d");
  using endpoint = upstream(() => completion(content));
  const generate = (key: string) =>
    generateAgentConfig({
      prompt: "描述",
      skills: [],
      credentials: { apiKey: key, baseUrl: endpoint.baseUrl, model: "demo" },
    });
  await expect(generate(apiKey)).rejects.toThrow("PARSE_ERROR");
  await expect(generate("name")).resolves.toMatchObject({ name: "助手" });
});

// 网关和模型返回的两层 JSON 都要验证，禁止将错误正文带给调用方。
test("malformed upstream and completion JSON map to parse errors", async () => {
  const { facade } = setup();
  for (const response of [
    completion("{"),
    new Response("{", { headers: { "content-type": "application/json" } }),
    new Response(null, { status: 204 }),
  ]) {
    using endpoint = upstream(() => response);
    await expect(
      facade.test({ apiKey: crypto.randomUUID(), baseUrl: endpoint.baseUrl, model: "probe" }),
    ).rejects.toThrow("PARSE_ERROR");
  }
});

// SDK 收到响应头后仍须限制等待正文的时间。
test("probe times out while waiting for the response body", async () => {
  const deadline = new AbortController();
  const timer = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const started = Promise.withResolvers<void>();
  using endpoint = upstream(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
            started.resolve();
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  try {
    const result = setup().facade.test({ apiKey: crypto.randomUUID(), baseUrl: endpoint.baseUrl, model: "probe" });
    await started.promise;
    await Bun.sleep(20);
    deadline.abort();
    await expect(result).rejects.toThrow("TIMEOUT");
  } finally {
    timer.mockRestore();
  }
});
