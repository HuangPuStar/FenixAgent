import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createGenerationSettings } from "../server/services/generation-config";

function setup() {
  const deployment = {
    systemConfigEncryptionKey: randomBytes(16).toString("hex"),
    legacyGeneration: { apiKey: crypto.randomUUID(), model: "legacy", baseUrl: "https://old.example/v1" },
  };
  const settings = createGenerationSettings(deployment);
  const input = { apiKey: crypto.randomUUID(), model: "current", baseUrl: "" };
  return { deployment, settings, input };
}

// 空表兼容旧部署，切换后即使留空地址也不得继承旧端点。
test("generation settings switch as a group", () => {
  const { settings, deployment, input } = setup();
  expect(settings.resolve({})).toEqual(deployment.legacyGeneration);
  const rows = settings.encode(input, {});
  expect(Object.keys(rows)).toHaveLength(3);
  expect(JSON.stringify(rows)).not.toContain(input.apiKey);
  expect(settings.resolve(rows)).toEqual({ ...input, baseUrl: "https://api.openai.com/v1" });
  expect(settings.view(rows)).toEqual({
    source: "database",
    configured: true,
    hasApiKey: true,
    baseUrl: "",
    model: input.model,
    encryptionReady: true,
  });
  expect(settings.view({}).source).toBe("environment");
  expect(JSON.stringify(settings.view({}))).not.toContain(deployment.legacyGeneration.apiKey);
});

// 换地址时测试和保存都必须重新输入密钥，损坏的记录不能混用旧端点。
test("key reuse requires the saved endpoint", () => {
  const { settings, input } = setup();
  const rows = settings.encode(input, {});
  const patch = { model: "next", baseUrl: "https://new.example/v1" };
  expect(() => settings.candidate(patch, rows)).toThrow("API_KEY_REQUIRED");
  expect(() => settings.encode(patch, rows)).toThrow("API_KEY_REQUIRED");
  expect(() => settings.candidate({ ...patch, baseUrl: "" }, {})).toThrow("API_KEY_REQUIRED");
  expect(settings.resolve(settings.encode({ ...patch, baseUrl: "" }, rows)).apiKey).toBe(input.apiKey);
  for (const broken of [
    { ...rows, "agent_generation.base_url": patch.baseUrl },
    { "agent_generation.model": "partial" },
    { ...rows, "agent_generation.api_key": "bad" },
  ]) {
    expect(() => settings.resolve(broken)).toThrow("CONFIG_ERROR");
    expect(settings.view(broken).configured).toBe(false);
    expect(settings.resolve(settings.encode(input, broken)).model).toBe(input.model);
  }
});

// 缺少部署密钥时仍可用旧环境，禁止明文保存，未配置时准确报告不可用。
test("missing encryption key blocks only storage", () => {
  const { deployment, input } = setup();
  const settings = createGenerationSettings({ legacyGeneration: deployment.legacyGeneration });
  expect(settings.resolve({}).model).toBe("legacy");
  expect(() => settings.encode(input, {})).toThrow("ENCRYPTION_UNAVAILABLE");
  expect(() => createGenerationSettings({}).resolve({})).toThrow("NOT_CONFIGURED");
  expect(createGenerationSettings({}).view({}).source).toBe("none");
});

// 不允许 URL 携带凭据、片段或查询参数。
test("reject unsupported generation destinations", () => {
  const { settings, input } = setup();
  for (const baseUrl of [
    "file:///etc",
    "https:///bad",
    `https://host/${"长".repeat(250)}`,
    "https://user@host/v1",
    "https://host/v1?key=a",
    "https://host/v1#fragment",
    "https://host/?",
  ]) {
    expect(() => settings.candidate({ ...input, baseUrl }, {})).toThrow("INVALID_CONFIG");
  }
});

// 不完整或无效的旧端点不能使生成请求返回用户输入错误。
test("invalid legacy settings are unavailable", () => {
  const { deployment } = setup();
  const settings = createGenerationSettings({ legacyGeneration: { ...deployment.legacyGeneration, baseUrl: "bad" } });
  expect(() => settings.resolve({})).toThrow("NOT_CONFIGURED");
});
