import { expect, test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const dockerAvailable = Bun.which("docker") !== null;
const dockerEngineAvailable =
  dockerAvailable && Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const env = {
  ...process.env,
  OSS_ROOT_ACCESS_KEY: "test-root-access",
  OSS_ROOT_SECRET_KEY: "test-root-secret-01234567890123456789",
  RCS_S3_ENDPOINT: "https://oss.example.test",
  RCS_S3_ACCESS_KEY_ID: "test-transfer-access",
  RCS_S3_SECRET_ACCESS_KEY: "test-transfer-secret-0123456789012345",
  RCS_S3_REGION: "us-east-1",
  RCS_BASE_URL: "https://console.example.test",
};

// Compose 的实际解析结果必须让主服务等待健康 OSS 和成功初始化，且 dev/prod 各存自己的数据。
test.skipIf(!dockerAvailable)("根开发与 main 编排内置持久 OSS 并阻断半初始化启动", async () => {
  for (const file of ["docker-compose.yml", "docker/main/docker-compose.yml"]) {
    const child = Bun.spawn(["docker", "compose", "-f", file, "config", "--format", "json"], {
      cwd: root,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ file, code, stderr }).toMatchObject({ file, code: 0 });
    const parsed = JSON.parse(stdout);
    const { oss, "oss-init": init, rcs } = parsed.services;
    expect(oss?.image).toBe("rustfs/rustfs:1.0.1");
    expect(oss.profiles).toBeUndefined();
    expect(oss.volumes).toContainEqual(
      expect.objectContaining({
        source: resolve(root, file === "docker-compose.yml" ? "oss-data" : "docker/main/oss-data"),
        target: "/data",
      }),
    );
    const ossData = oss.volumes.find((volume: { target: string }) => volume.target === "/data");
    for (const mount of rcs.volumes.filter((volume: { type: string }) => volume.type === "bind")) {
      expect(ossData.source === mount.source || ossData.source.startsWith(`${mount.source}/`)).toBe(false);
      expect(mount.source.startsWith(`${ossData.source}/`)).toBe(false);
    }
    expect(init.depends_on.oss.condition).toBe("service_healthy");
    expect(init.environment.S3_ENDPOINT).toBe("http://oss:9000");
    expect(rcs.depends_on["oss-init"].condition).toBe("service_completed_successfully");
    expect(rcs.environment.RCS_S3_ENDPOINT).toBe("https://oss.example.test");
    expect(rcs.environment.OSS_ROOT_SECRET_KEY).toBe("");
    expect(oss.ports.every((port: { host_ip: string }) => port.host_ip === "127.0.0.1")).toBe(true);
  }
});

// 初始化脚本必须先验证密钥而不是带着默认管理员身份请求服务器。
test("OSS 初始化缺失管理员凭据时立即拒绝", async () => {
  const child = Bun.spawn(["sh", "docker/main/init-oss.sh"], {
    cwd: root,
    env: { PATH: process.env.PATH },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code).not.toBe(0);
  expect(stderr).toContain("OSS_ROOT_ACCESS_KEY");
});

// 未填写新配置的旧部署仍须可解析整份文件，数据库单独启动不得被 OSS 插值拦截。
test.skipIf(!dockerAvailable)("缺少 OSS 凭据时只读停止命令和仅 postgres 启动仍可解析", async () => {
  const missingEnv = Object.fromEntries(
    Object.entries(env).map(([key, value]) => [key, /^(OSS_|RCS_S3_|RCS_BASE_URL)/.test(key) ? "" : value]),
  );
  for (const file of ["docker-compose.yml", "docker/main/docker-compose.yml"]) {
    const child = Bun.spawn(
      ["docker", "compose", "--env-file", "/dev/null", "-f", file, "config", "--format", "json"],
      { cwd: root, env: missingEnv, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.services.oss.environment.RUSTFS_ACCESS_KEY).toBe("");
    expect(parsed.services.oss.environment.RUSTFS_SECRET_KEY).toBe("");
    if (!dockerEngineAvailable) continue;
    for (const action of [["ps"], ["logs", "--tail", "0"], ["--dry-run", "down"]]) {
      const readOnly = Bun.spawn(
        ["docker", "compose", "--env-file", "/dev/null", "-p", "fenix-oss-missing-config-test", "-f", file, ...action],
        { cwd: root, env: missingEnv, stdout: "pipe", stderr: "pipe" },
      );
      const [readOnlyCode] = await Promise.all([
        readOnly.exited,
        new Response(readOnly.stdout).text(),
        new Response(readOnly.stderr).text(),
      ]);
      expect(readOnlyCode).toBe(0);
    }
    const postgres = Bun.spawn(
      [
        "docker",
        "compose",
        "--dry-run",
        "--env-file",
        "/dev/null",
        "-p",
        "fenix-oss-missing-config-test",
        "-f",
        file,
        "up",
        "-d",
        "postgres",
      ],
      { cwd: root, env: missingEnv, stdout: "pipe", stderr: "pipe" },
    );
    const [postgresCode] = await Promise.all([
      postgres.exited,
      new Response(postgres.stdout).text(),
      new Response(postgres.stderr).text(),
    ]);
    expect(postgresCode).toBe(0);
  }
});

// OSS 自身的启动入口拒绝空凭据，不能让移除 Compose 必填插值后回退到镜像内建管理员口令。
test("OSS 运行入口拒绝空管理员凭据", async () => {
  const child = Bun.spawn(["sh", "docker/main/start-oss.sh"], {
    cwd: root,
    env: { PATH: process.env.PATH },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code).not.toBe(0);
  expect(stderr).toContain("RUSTFS_ACCESS_KEY");
});
