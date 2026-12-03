import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const enabled = process.env.RUN_OSS_INTEGRATION === "1";
const keep = process.env.KEEP_OSS_INTEGRATION === "1";
const root = resolve(import.meta.dir, "../..");
const container = `fenix-oss-test-${crypto.randomUUID().slice(0, 8)}`;
let directory = "";
let endpoint = "";
let credentials: Record<string, string> = {};

/** 执行真实子进程；调用方只断言状态，不将凭据或响应正文带入失败日志。 */
async function run(args: string[], env = process.env) {
  const child = Bun.spawn(args, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

/** 对隔离实例发送 SigV4 请求；仅返回 HTTP 状态与受控响应，不输出签名或凭据。 */
async function request(method: string, path: string, admin = false, data?: string, headers: string[] = []) {
  const access = credentials[admin ? "OSS_ROOT_ACCESS_KEY" : "RCS_S3_ACCESS_KEY_ID"];
  const secret = credentials[admin ? "OSS_ROOT_SECRET_KEY" : "RCS_S3_SECRET_ACCESS_KEY"];
  const responseFile = join(directory, `response-${crypto.randomUUID()}`);
  const args = [
    "curl",
    "-sS",
    "--max-time",
    "10",
    "--aws-sigv4",
    "aws:amz:us-east-1:s3",
    "--user",
    `${access}:${secret}`,
    "-X",
    method,
    "-o",
    responseFile,
    "-w",
    "%{http_code}",
  ];
  for (const header of headers) args.push("-H", header);
  if (data !== undefined) args.push("--data-binary", data);
  args.push(`${endpoint}${path}`);
  const result = await run(args);
  return { status: Number(result.stdout), body: await readFile(responseFile, "utf8") };
}

beforeAll(async () => {
  if (!enabled) return;
  directory = await mkdtemp(join(tmpdir(), "fenix-oss-integration-"));
  await mkdir(join(directory, "data"));
  await chmod(join(directory, "data"), 0o777);
  credentials = {
    OSS_ROOT_ACCESS_KEY: `root${crypto.randomUUID().replaceAll("-", "")}`,
    OSS_ROOT_SECRET_KEY: crypto.randomUUID().replaceAll("-", ""),
    RCS_S3_ACCESS_KEY_ID: `transfer${crypto.randomUUID().replaceAll("-", "")}`,
    RCS_S3_SECRET_ACCESS_KEY: crypto.randomUUID().replaceAll("-", ""),
  };
  const envFile = join(directory, "oss.env");
  await writeFile(
    envFile,
    `RUSTFS_ACCESS_KEY=${credentials.OSS_ROOT_ACCESS_KEY}\nRUSTFS_SECRET_KEY=${credentials.OSS_ROOT_SECRET_KEY}\nRUSTFS_CONSOLE_ENABLE=false\n`,
    { mode: 0o600 },
  );
  const started = await run([
    "docker",
    "run",
    "-d",
    "--name",
    container,
    "-p",
    "127.0.0.1::9000",
    "-p",
    "127.0.0.1::9443",
    "--env-file",
    envFile,
    "-v",
    `${join(directory, "data")}:/data`,
    "-v",
    `${join(root, "docker/main/start-oss.sh")}:/start-oss.sh:ro`,
    "--entrypoint",
    "/bin/sh",
    "rustfs/rustfs:1.0.1",
    "/start-oss.sh",
  ]);
  expect(started.code).toBe(0);
  const port = await run(["docker", "port", container, "9000/tcp"]);
  endpoint = `http://${port.stdout.trim()}`;
  let healthy = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      healthy = (await fetch(`${endpoint}/health`)).ok;
    } catch {
      /* 隔离容器尚未监听。 */
    }
    if (healthy) break;
    await Bun.sleep(250);
  }
  expect(healthy).toBe(true);
  await writeFile(
    join(directory, "session.json"),
    JSON.stringify({ container, endpoint, bucket: "fenix-transfers", region: "us-east-1", ...credentials }),
    { mode: 0o600 },
  );
  if (keep) console.info(`OSS integration session: ${join(directory, "session.json")}`);
}, 30000);

afterAll(async () => {
  if (!enabled || keep) return;
  await run(["docker", "rm", "-f", `${container}-proxy`]);
  await run(["docker", "rm", "-f", container]);
  await rm(directory, { recursive: true, force: true });
});

/** 用真实初始化脚本收敛隔离实例。 */
async function initialize(bucket = "fenix-transfers", expectedFailure = false) {
  const initEnv = {
    ...credentials,
    S3_ENDPOINT: "http://127.0.0.1:9000",
    RCS_S3_REGION: "us-east-1",
    RCS_BASE_URL: "https://console.example.test",
    RCS_FILE_TRANSFER_S3_BUCKET: bucket,
  };
  const envFile = join(directory, "init.env");
  await writeFile(
    envFile,
    Object.entries(initEnv)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n"),
    { mode: 0o600 },
  );
  const result = await run([
    "docker",
    "run",
    "--rm",
    "--network",
    `container:${container}`,
    "--env-file",
    envFile,
    "-v",
    `${join(root, "docker/main/init-oss.sh")}:/init.sh:ro`,
    "--entrypoint",
    "/bin/sh",
    "rustfs/rustfs:1.0.1",
    "/init.sh",
  ]);
  if (result.code !== 0 && !expectedFailure) console.error(result.stderr);
  return result;
}

// 真正运行脚本两次，第二次必须保留已上传对象，而非通过重建桶获得幂等假象。
test.skipIf(!enabled)(
  "初始化重复执行保留对象且应用凭据可以搬运 workspace 对象",
  async () => {
    expect((await initialize()).code).toBe(0);
    const tags = await request("GET", "/fenix-transfers?tagging", true);
    expect(tags.status).toBe(200);
    expect(tags.body).toContain("<Key>fenix-purpose</Key><Value>workspace-file-transfers-v1</Value>");
    expect((await request("PUT", "/fenix-transfers/workspace/test/sentinel", false, "preserve-me")).status).toBe(200);
    expect((await initialize()).code).toBe(0);
    const object = await request("GET", "/fenix-transfers/workspace/test/sentinel");
    expect(object.status).toBe(200);
    expect(object.body).toBe("preserve-me");
    expect((await request("DELETE", "/fenix-transfers/workspace/test/sentinel")).status).toBe(403);
    expect((await request("DELETE", "/fenix-transfers/workspace/test/sentinel", true)).status).toBe(204);
  },
  30000,
);

// 生命周期与 CORS 必须存在于真实 RustFS 配置，匿名与不匹配的 Origin 均不能访问对象。
test.skipIf(!enabled)("临时桶私有并配置整桶一天过期和控制台 CORS", async () => {
  const lifecycle = await request("GET", "/fenix-transfers?lifecycle", true);
  expect(lifecycle.status).toBe(200);
  expect(lifecycle.body).toContain("<Days>1</Days>");
  expect(lifecycle.body).toContain("<Status>Enabled</Status>");
  expect(lifecycle.body).toMatch(/<Prefix\s*\/>|<Prefix><\/Prefix>/);
  const cors = await request("GET", "/fenix-transfers?cors", true);
  expect(cors.status).toBe(200);
  expect(cors.body).toContain("https://console.example.test");
  expect(cors.body).toContain("<AllowedMethod>PUT</AllowedMethod>");
  const preflight = await fetch(`${endpoint}/fenix-transfers/workspace/test/object`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://console.example.test",
      "Access-Control-Request-Method": "PUT",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  expect(preflight.ok).toBe(true);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://console.example.test");
  const otherOrigin = await fetch(`${endpoint}/fenix-transfers/workspace/test/object`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://untrusted.example.test",
      "Access-Control-Request-Method": "PUT",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  expect(otherOrigin.headers.get("access-control-allow-origin")).toBeNull();
  const denied = await fetch(`${endpoint}/fenix-transfers/workspace/test/object`);
  expect(denied.status).toBe(403);
});

// 误填已有业务桶时必须在任何写配置前拒绝；已有对象、匿名策略、ACL 与长期保留规则保持不变。
test.skipIf(!enabled)(
  "未标记业务桶初始化失败且不改写对象或桶配置",
  async () => {
    expect((await request("PUT", "/business-bucket", true)).status).toBe(200);
    expect((await request("PUT", "/business-bucket/assets/keep", true, "business-content")).status).toBe(200);
    const policy = JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: "*",
          Action: ["s3:GetObject"],
          Resource: ["arn:aws:s3:::business-bucket/assets/*"],
        },
      ],
    });
    expect(
      (await request("PUT", "/business-bucket?policy", true, policy, ["Content-Type: application/json"])).status,
    ).toBe(204);
    const lifecycle =
      '<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ID>business-retention</ID><Filter><Prefix>archive/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>90</Days></Expiration></Rule></LifecycleConfiguration>';
    const digest = new Bun.CryptoHasher("md5").update(lifecycle).digest("base64");
    expect(
      (
        await request("PUT", "/business-bucket?lifecycle", true, lifecycle, [
          "Content-Type: application/xml",
          `Content-MD5: ${digest}`,
        ])
      ).status,
    ).toBe(200);
    const before = new Map<string, { status: number; body: string }>();
    for (const query of ["policy", "lifecycle", "acl", "tagging"])
      before.set(query, await request("GET", `/business-bucket?${query}`, true));
    const result = await initialize("business-bucket", true);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("unmarked");
    for (const [query, expected] of before) {
      const actual = await request("GET", `/business-bucket?${query}`, true);
      expect(actual.status).toBe(expected.status);
      // ACL 含管理员 access ID，失败输出只显示比较结果，不能回显完整管理响应。
      expect(actual.body === expected.body).toBe(true);
    }
    const object = await request("GET", "/business-bucket/assets/keep", true);
    expect(object.status).toBe(200);
    expect(object.body).toBe("business-content");
    const foreignTag =
      '<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet><Tag><Key>fenix-purpose</Key><Value>business-archive</Value></Tag></TagSet></Tagging>';
    expect(
      (
        await request("PUT", "/business-bucket?tagging", true, foreignTag, [
          "Content-Type: application/xml",
          `Content-MD5: ${new Bun.CryptoHasher("md5").update(foreignTag).digest("base64")}`,
        ])
      ).status,
    ).toBe(200);
    before.set("tagging", await request("GET", "/business-bucket?tagging", true));
    expect((await initialize("business-bucket", true)).code).not.toBe(0);
    for (const [query, expected] of before) {
      const actual = await request("GET", `/business-bucket?${query}`, true);
      expect(actual.status).toBe(expected.status);
      expect(actual.body === expected.body).toBe(true);
    }
  },
  30000,
);

// 应用账号只有临时桶 workspace 前缀的对象权限，不能建桶、列桶、改策略或访问其他业务桶。
test.skipIf(!enabled)("最小凭据拒绝桶管理、跨桶与前缀外对象", async () => {
  expect((await request("PUT", "/other-bucket", true)).status).toBe(200);
  for (const [method, path] of [
    ["PUT", "/fenix-transfers/outside"],
    ["PUT", "/other-bucket/workspace/test/object"],
    ["PUT", "/unapproved-bucket"],
    ["GET", "/fenix-transfers?list-type=2"],
    ["GET", "/rustfs/admin/v3/list-users"],
    ["GET", "/fenix-transfers?lifecycle"],
    ["GET", "/fenix-transfers?tagging"],
  ])
    expect((await request(method!, path!)).status).toBe(403);
});

// 真实 nginx 解析 TLS 配置并执行请求上限；入口只发布传输前缀且不破坏签名 Host/query。
test.skipIf(!enabled)(
  "TLS 入口保留签名并在读取正文前拒绝超过 1GiB 的 PUT",
  async () => {
    const tls = join(directory, "tls");
    for (const name of ["oss", "console"]) {
      await mkdir(join(tls, name), { recursive: true });
      const certificate = await run([
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(tls, name, "privkey.pem"),
        "-out",
        join(tls, name, "fullchain.pem"),
        "-days",
        "1",
        "-subj",
        `/CN=${name}.example.com`,
      ]);
      expect(certificate.code).toBe(0);
    }
    const config = (await readFile(join(root, "docker/main/file-transfer-nginx.conf"), "utf8"))
      .replaceAll("listen 443 ssl", "listen 9443 ssl")
      .replace("127.0.0.1:19000", "127.0.0.1:9000");
    await writeFile(join(directory, "proxy.conf"), config);
    const mounts = [
      "-v",
      `${join(directory, "proxy.conf")}:/etc/nginx/conf.d/default.conf:ro`,
      "-v",
      `${tls}:/etc/nginx/tls:ro`,
    ];
    const syntax = await run(["docker", "run", "--rm", ...mounts, "--entrypoint", "nginx", "nginx:1.28-alpine", "-t"]);
    expect(syntax.code).toBe(0);
    const started = await run([
      "docker",
      "run",
      "-d",
      "--name",
      `${container}-proxy`,
      "--network",
      `container:${container}`,
      ...mounts,
      "--entrypoint",
      "nginx",
      "nginx:1.28-alpine",
      "-g",
      "daemon off;",
    ]);
    expect(started.code).toBe(0);
    const port = Number((await run(["docker", "port", container, "9443/tcp"])).stdout.trim().split(":").at(-1));
    const publicOrigin = `https://oss.example.com:${port}`;
    const client = new Bun.S3Client({
      endpoint: publicOrigin,
      bucket: "fenix-transfers",
      region: "us-east-1",
      accessKeyId: credentials.RCS_S3_ACCESS_KEY_ID,
      secretAccessKey: credentials.RCS_S3_SECRET_ACCESS_KEY,
    });
    const signed = client.presign("workspace/test/proxy", { method: "PUT", expiresIn: 60 });
    const options = [
      "curl",
      "-k",
      "-sS",
      "--max-time",
      "10",
      "--resolve",
      `oss.example.com:${port}:127.0.0.1`,
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
    ];
    let response = await run([...options, "-X", "PUT", "--data-binary", "proxy-roundtrip", signed]);
    expect(response.stdout).toBe("200");
    response = await run([
      ...options,
      "-X",
      "PUT",
      "-H",
      "Content-Length: 1073741825",
      "--data-binary",
      "",
      `${publicOrigin}/fenix-transfers/workspace/test/oversize`,
    ]);
    expect(response.stdout).toBe("413");
    response = await run([...options, `${publicOrigin}/rustfs/admin/v3/list-users`]);
    expect(response.stdout).toBe("404");
  },
  30000,
);
