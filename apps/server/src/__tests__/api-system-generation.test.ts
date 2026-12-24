import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createSystemGenerationRoutes, createWebAgentGenerationRoutes } from "@fenix/agent-config/server";
import {
  createStubAgentConfigServerModule,
  installAgentConfigModule,
  resetAgentConfigModuleForTesting,
} from "@fenix/agent-config/server/testing";
import { initializeTestApplicationInfrastructure, resetAllStubs } from "@fenix/platform-sdk/testing";
import {
  createStubSkillFacade,
  createStubSkillServerModule,
  installSkillServerModule,
  resetSkillServerModuleForTesting,
} from "@fenix/resource-skill/server/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { authGuardPlugin, resetTestAuth, setTestAuth } from "../plugins/auth";
import { systemApiAuthPlugin } from "../plugins/system-api-auth";

// 即使是组织管理员的会话和普通 API Key 也无权读写或试连平台配置。
test("all generation settings routes require a system key and redact invalid inputs", async () => {
  const prior = process.env.RCS_SYSTEM_API_KEYS;
  const admin = crypto.randomUUID();
  const apiKey = crypto.randomUUID();
  process.env.RCS_SYSTEM_API_KEYS = admin;
  try {
    const app = createSystemGenerationRoutes({ systemApiGuardPlugin: systemApiAuthPlugin });
    for (const method of ["GET", "PUT", "POST"]) {
      const path = `http://localhost/api/system/config/agent-generation${method === "POST" ? "/test" : ""}`;
      const send = (token: string, model: unknown) =>
        app.handle(
          new Request(path, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              cookie: "active_org_id=example",
            },
            body: method === "GET" ? undefined : JSON.stringify({ model, baseUrl: "", apiKey }),
          }),
        );
      expect((await send(crypto.randomUUID(), "model")).status).toBe(401);
      if (method !== "GET") {
        const invalid = await send(admin, 123);
        expect([400, 422]).toContain(invalid.status);
        expect(await invalid.text()).not.toContain(apiKey);
      }
    }
  } finally {
    if (prior === undefined) delete process.env.RCS_SYSTEM_API_KEYS;
    else process.env.RCS_SYSTEM_API_KEYS = prior;
  }
});

const connectionString = process.env.TEST_EXTERNAL_API_DATABASE_URL;

// 真实系统守卫和用户守卫接入同一隔离库，验证管理端切换后两组织只发送并绑定各自可见的技能。
test.skipIf(!connectionString)(
  "system settings apply to the next generation request across organizations",
  async () => {
    const schema = `generation_${randomBytes(10).toString("hex")}`;
    const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
    const prior = process.env.RCS_SYSTEM_API_KEYS;
    const admin = crypto.randomUUID();
    const apiKey = crypto.randomUUID();
    const prompts: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== `Bearer ${apiKey}`) return new Response(null, { status: 401 });
        prompts.push(await request.text());
        const content = JSON.stringify({ name: "助手", systemPrompt: "检索", skills: ["team-alpha", "team-beta"] });
        return Response.json({ choices: [{ message: { content } }] });
      },
    });
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query("CREATE TABLE system_config (LIKE public.system_config INCLUDING ALL)");
      process.env.RCS_SYSTEM_API_KEYS = admin;
      resetAllStubs();
      initializeTestApplicationInfrastructure({
        database: drizzle(pool),
        moduleConfigs: {
          "agent-config": { hiddenSidebarTabs: "", systemConfigEncryptionKey: randomBytes(16).toString("hex") },
        },
      });
      installAgentConfigModule(createStubAgentConfigServerModule());
      installSkillServerModule(
        createStubSkillServerModule({
          facade: createStubSkillFacade({
            list: async (actor) => {
              const name = actor.activeOrganizationId;
              if (!name) throw new Error("Expected an active organization");
              return {
                items: [
                  {
                    id: crypto.randomUUID(),
                    name,
                    description: name,
                    path: "",
                    scope: { organizationId: name, ownerUserId: actor.userId, visibility: "private" },
                    access: { actions: ["read"] },
                  },
                ],
                total: 1,
              };
            },
          }),
        }),
      );
      const management = createSystemGenerationRoutes({ systemApiGuardPlugin: systemApiAuthPlugin });
      const web = createWebAgentGenerationRoutes({ authGuardPlugin });
      function manage(method: string, body?: object) {
        return management.handle(
          new Request(`http://localhost/api/system/config/agent-generation${method === "POST" ? "/test" : ""}`, {
            method,
            headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
      }
      function generate(organizationId: string) {
        const id = crypto.randomUUID();
        setTestAuth({
          user: { id, email: "user@example.test", name: "user" },
          authContext: { organizationId, userId: id, role: "admin" },
        });
        return web.handle(
          new Request("http://localhost/agent-generation", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ prompt: "生成助手" }),
          }),
        );
      }
      expect((await generate("team-alpha")).status).toBe(503);
      const input = { model: "generation", baseUrl: `${server.url.origin}/v1`, apiKey };
      expect((await manage("POST", input)).status).toBe(200);
      expect(await (await manage("GET")).json()).toMatchObject({ data: { source: "none" } });
      const saved = await manage("PUT", input);
      expect(saved.status).toBe(200);
      expect(await saved.text()).not.toContain(apiKey);
      expect(await (await manage("GET")).json()).toMatchObject({ data: { source: "database", hasApiKey: true } });
      for (const org of ["team-alpha", "team-beta"]) {
        const result = await generate(org);
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ data: { skills: [{ name: org }] } });
      }
      expect(prompts).toHaveLength(3);
      expect(prompts[1]).not.toContain("team-beta");
      expect(prompts[2]).not.toContain("team-alpha");
    } finally {
      server.stop(true);
      resetTestAuth();
      resetAgentConfigModuleForTesting();
      resetSkillServerModuleForTesting();
      resetAllStubs();
      if (prior === undefined) delete process.env.RCS_SYSTEM_API_KEYS;
      else process.env.RCS_SYSTEM_API_KEYS = prior;
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  },
);
