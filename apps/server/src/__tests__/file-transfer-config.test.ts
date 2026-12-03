import { expect, test } from "bun:test";
import { getMachineConfig, type MachineModuleConfig } from "@fenix/resource-machine/server";
import { initializeMachineModuleConfig } from "@fenix/resource-machine/server/testing";
import { resolveAssemblyEnv } from "../bootstrap/assembly-env";
import { buildModuleConfigs } from "../bootstrap/module-configs";
import { applyEnv, config } from "../config";

const baseInput = { DATABASE_URL: "postgres://127.0.0.1:5432/fenix" };
const connection = {
  RCS_S3_ENDPOINT: "https://oss.example.test",
  RCS_S3_ACCESS_KEY_ID: "transfer-test-key",
  RCS_S3_SECRET_ACCESS_KEY: "transfer-test-secret",
  RCS_S3_REGION: "us-east-1",
};

/** 经过真实装配声明、宿主投影与 Machine 配置校验。 */
async function project(input: Record<string, unknown>) {
  const { env } = await resolveAssemblyEnv({ input: { ...baseInput, ...input } });
  applyEnv(env);
  return buildModuleConfigs(env, config).machine as MachineModuleConfig;
}

// 源码开发未接入 OSS 时仍可启动，桶默认值不会自行开启传输功能。
test("全无 S3 配置时不启用大文件中转", async () => {
  expect((await project({})).fileTransfer).toBeUndefined();
  expect(
    (await project(Object.fromEntries(Object.keys(connection).map((key) => [key, ""])))).fileTransfer,
  ).toBeUndefined();
});

// 任一连接字段缺失必须阻断启动，避免拿半份配置接收用户上传。
test("拒绝所有部分 S3 配置且错误不含密钥", async () => {
  for (const missing of Object.keys(connection)) {
    const partial = Object.fromEntries(Object.entries(connection).filter(([key]) => key !== missing));
    await expect(project(partial)).rejects.toThrow("RCS_S3_");
    try {
      await project(partial);
    } catch (error) {
      expect(String(error)).not.toContain(connection.RCS_S3_SECRET_ACCESS_KEY);
    }
  }
});

// 共享连接与 Machine 自有桶名必须完整穿过装配边界，且由模块 getter 校验。
test("完整配置投影至 Machine 并保留默认与自定义桶名", async () => {
  const expected = {
    endpoint: "https://oss.example.test",
    accessKeyId: "transfer-test-key",
    secretAccessKey: "transfer-test-secret",
    region: "us-east-1",
    bucket: "fenix-transfers",
  };
  const projected = await project(connection);
  expect(projected.fileTransfer).toEqual(expected);
  initializeMachineModuleConfig(projected);
  expect(getMachineConfig().fileTransfer).toEqual(expected);
  expect((await project({ ...connection, RCS_FILE_TRANSFER_S3_BUCKET: "custom-transfers" })).fileTransfer).toEqual({
    ...expected,
    bucket: "custom-transfers",
  });
});

// 内网可以使用 HTTP 域名或 IP，签名入口仍完整穿过宿主装配与 Machine 配置校验。
test.each([
  ["http://10.0.0.8:9000", "http://10.0.0.8:9000"],
  ["http://oss.internal:9000/", "http://oss.internal:9000"],
  ["http://[fd00::8]:9000", "http://[fd00::8]:9000"],
])("支持内网 HTTP S3 入口 %s", async (endpoint, expected) => {
  const projected = await project({ ...connection, RCS_S3_ENDPOINT: endpoint });
  initializeMachineModuleConfig(projected);
  expect(getMachineConfig().fileTransfer?.endpoint).toBe(expected);
});

// HTTP 和 HTTPS 都必须拒绝用户信息、query、fragment 或对象路径，避免签名错位及凭据泄漏。
test("拒绝无效的 S3 origin 和桶名", async () => {
  for (const endpoint of [
    "ftp://oss.example.test",
    "ws://oss.internal:9000",
    "https://user:password@oss.example.test",
    "https://oss.example.test/bucket",
    "https://oss.example.test?token=secret",
    "https://oss.example.test#fragment",
    "http://user:password@oss.internal:9000",
    "http://oss.internal:9000/bucket",
    "http://oss.internal:9000?token=secret",
    "http://oss.internal:9000#fragment",
  ]) {
    await expect(project({ ...connection, RCS_S3_ENDPOINT: endpoint })).rejects.toThrow();
  }
  await expect(project({ ...connection, RCS_FILE_TRANSFER_S3_BUCKET: "bad/bucket" })).rejects.toThrow();
});
