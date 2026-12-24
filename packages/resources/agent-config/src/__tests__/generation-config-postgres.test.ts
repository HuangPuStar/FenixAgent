import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createSystemGenerationFacade } from "../server/facades/system-generation-facade";
import { systemConfigRepository } from "../server/repositories/system-config";
import { GENERATION_KEYS } from "../server/services/generation-config";

const connectionString = process.env.TEST_EXTERNAL_API_DATABASE_URL;

// 每次创建隔离 schema，验证迁移后的真实约束、并发首次保存与失败回滚，不触碰实际配置。
test.skipIf(!connectionString)("PostgreSQL keeps concurrent config writes atomic across instances", async () => {
  const schema = `config_${randomBytes(10).toString("hex")}`;
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}`, max: 6 });
  const db = drizzle(pool);
  const store = systemConfigRepository(GENERATION_KEYS, () => db);
  const deployment = { hiddenSidebarTabs: "", systemConfigEncryptionKey: randomBytes(16).toString("hex") };
  const makeInstance = () => createSystemGenerationFacade(store, () => deployment);
  const reader = makeInstance();
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query("CREATE TABLE system_config (LIKE public.system_config INCLUDING ALL)");
    const writes = Array.from({ length: 8 }, (_, i) => ({
      apiKey: crypto.randomUUID(),
      baseUrl: `https://service-${i}.example/v1`,
      model: `model-${i}`,
    }));
    await Promise.all(writes.map((input) => makeInstance().save(input)));
    const winner = await reader.resolve();
    expect(writes).toContainEqual(winner);
    const saved = await store.read();
    expect(Object.keys(saved)).toHaveLength(3);
    expect(JSON.stringify(saved)).not.toContain(winner.apiKey);
    await expect(reader.save({ model: "stale", baseUrl: "https://other.example" })).rejects.toThrow("API_KEY_REQUIRED");
    await pool.query("ALTER TABLE system_config ADD CHECK (value <> 'reject-model')");
    await expect(reader.save({ ...writes[0], model: "reject-model" })).rejects.toThrow();
    expect(await store.read()).toEqual(saved);
    await makeInstance().save({ model: "next", baseUrl: winner.baseUrl });
    expect(await reader.resolve()).toEqual({ ...winner, model: "next" });
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await pool.end();
    }
  }
});
