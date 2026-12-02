import { afterAll, expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const temporary = await mkdtemp(join(tmpdir(), "fenix-deploy-oss-validation-"));
afterAll(() => rm(temporary, { recursive: true, force: true }));

/** 在复制的真实交付面执行部署脚本；docker 仅替换容器操作，检查脚本的启动门禁。 */
async function invoke(action: string) {
  const directory = join(temporary, action);
  const dockerDir = join(directory, "docker");
  await mkdir(join(dockerDir, "main"), { recursive: true });
  await mkdir(join(dockerDir, "lib"));
  await mkdir(join(directory, "bin"));
  for (const file of [
    "deploy.sh",
    "lib/config.sh",
    "main/docker-compose.yml",
    "main/.env.example",
    "deploy.env.example",
  ]) {
    await copyFile(join(root, "docker", file), join(dockerDir, file));
  }
  await writeFile(join(dockerDir, "deploy.env"), "");
  await writeFile(join(dockerDir, "main/.env"), "RCS_IMAGE_TAG=sha-test\n");
  const stub = join(directory, "bin/docker");
  await writeFile(
    stub,
    `#!/usr/bin/env bash
if [[ "$*" == "compose version --short" ]]; then echo 2.30.0; fi
if [[ "$*" == *" up "* || "$*" == *" run "* || "$*" == *" pull "* ]]; then echo started > "${directory}/started"; fi
exit 0
`,
  );
  await chmod(stub, 0o755);
  const child = Bun.spawn(["bash", join(dockerDir, "deploy.sh"), action, ...(action === "logs" ? ["rcs"] : [])], {
    cwd: directory,
    env: { PATH: `${join(directory, "bin")}:${process.env.PATH}`, HOME: process.env.HOME, LC_ALL: "C" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const started = await readFile(join(directory, "started"), "utf8").then(
    () => true,
    () => false,
  );
  return { code, stdout, stderr, started };
}

// 不能用移除 Compose 必填插值的方式绕开应用启动前校验；init 同样应报告缺项。
test("旧 env 的启动部署校验拒绝缺失 OSS 配置，init 明确列出缺项", async () => {
  for (const action of ["validate", "up", "deploy", "init"]) {
    const result = await invoke(action);
    expect(result.code).toBe(action === "init" ? 0 : 1);
    expect(result.started).toBe(false);
    for (const key of [
      "OSS_ROOT_ACCESS_KEY",
      "OSS_ROOT_SECRET_KEY",
      "RCS_S3_ENDPOINT",
      "RCS_S3_ACCESS_KEY_ID",
      "RCS_S3_SECRET_ACCESS_KEY",
      "RCS_BASE_URL",
    ])
      expect(result.stderr).toContain(key);
    expect(result.stdout).not.toContain("可以直接启动");
  }
});

// 修复配置前也必须允许查看日志/状态与停止旧部署；这些操作不会触发新配置校验。
test("缺少 OSS 配置时部署脚本仍允许 ps logs down", async () => {
  for (const action of ["ps", "logs", "down"]) {
    const result = await invoke(action);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("必填项");
  }
});
