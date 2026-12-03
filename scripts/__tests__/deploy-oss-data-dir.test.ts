import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const temporary = await mkdtemp(join(tmpdir(), "fenix-deploy-oss-"));
afterAll(() => rm(temporary, { recursive: true, force: true }));

// 独立 OSS 目录必须在启动前准备，并继续受显式 purge-data 清理控制。
test("部署入口准备独立 OSS 目录且仅在确认清理后删除", async () => {
  for (const action of ["up", "deploy"]) {
    const delivery = join(temporary, action);
    const dockerDir = join(delivery, "docker");
    await mkdir(join(dockerDir, "main"), { recursive: true });
    await mkdir(join(dockerDir, "lib"));
    await mkdir(join(delivery, "bin"));
    await copyFile(join(root, "docker/deploy.sh"), join(dockerDir, "deploy.sh"));
    await copyFile(join(root, "docker/lib/config.sh"), join(dockerDir, "lib/config.sh"));
    await writeFile(join(dockerDir, "main/docker-compose.yml"), "name: fenix\nservices:\n  rcs:\n    image: scratch\n");
    await writeFile(join(dockerDir, "main/.env"), "RCS_IMAGE_TAG=sha-test\n");
    await writeFile(join(dockerDir, "deploy.env"), "");
    const dockerStub = join(delivery, "bin/docker");
    await writeFile(
      dockerStub,
      `#!/usr/bin/env bash
if [[ "$*" == "compose version --short" ]]; then echo 2.30.0; exit 0; fi
if [[ "$*" == *" up "* || "$*" == *" run "* ]]; then
  [[ -d "${dockerDir}/main/oss-data" ]] || exit 79
  echo prepared >> "${delivery}/observed"
fi
exit 0
`,
    );
    await chmod(dockerStub, 0o755);
    const child = Bun.spawn(["bash", join(dockerDir, "deploy.sh"), action], {
      cwd: delivery,
      env: { PATH: `${join(delivery, "bin")}:${process.env.PATH}`, HOME: process.env.HOME, LC_ALL: "C" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect((await readFile(join(delivery, "observed"), "utf8")).trim()).toContain("prepared");
    for (const confirmed of [false, true]) {
      const down = Bun.spawn(
        ["bash", join(dockerDir, "deploy.sh"), "down", "--purge-data", ...(confirmed ? ["--yes"] : [])],
        {
          cwd: delivery,
          env: { PATH: `${join(delivery, "bin")}:${process.env.PATH}`, HOME: process.env.HOME, LC_ALL: "C" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [downCode] = await Promise.all([
        down.exited,
        new Response(down.stdout).text(),
        new Response(down.stderr).text(),
      ]);
      expect(downCode).toBe(0);
      expect(existsSync(join(dockerDir, "main/oss-data"))).toBe(!confirmed);
    }
  }
});
