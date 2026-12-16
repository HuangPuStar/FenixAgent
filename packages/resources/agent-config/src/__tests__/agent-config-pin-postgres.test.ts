import { expect, test } from "bun:test";
import { initializeTestApplicationInfrastructure, resetAllStubs } from "@fenix/platform-sdk/testing";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createAgentConfigRepository } from "../server/repositories/agent-config-resource";

const connectionString = process.env.TEST_EXTERNAL_API_DATABASE_URL;
const unused = async (): Promise<never> => {
  throw new Error("个人偏好不读取智能体配置");
};
const repository = createAgentConfigRepository({ list: unused, count: unused, findById: unused });

// 只在显式指定的隔离库验证 PostgreSQL 唯一键、行锁、条件更新及级联删除。
test.skipIf(!connectionString)("置顶并发幂等、按组织与用户隔离，并随用户或资源删除", async () => {
  const pool = new Pool({ connectionString, max: 5 });
  const owner = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const agentConfigId = crypto.randomUUID();
  const target = { organizationId, userId, agentConfigId };
  const otherUser = { ...target, userId: owner };
  const otherOrg = { ...target, organizationId: crypto.randomUUID() };
  async function rows() {
    return (
      await pool.query(
        "SELECT id, pinned_at, created_at, updated_at FROM agent_config_user_preference WHERE agent_config_id=$1",
        [agentConfigId],
      )
    ).rows;
  }
  resetAllStubs();
  try {
    initializeTestApplicationInfrastructure({ database: drizzle(pool) });
    for (const id of [owner, userId]) {
      await pool.query('INSERT INTO "user" (id,name,email) VALUES ($1::text,$1::text,$2::text)', [
        id,
        `${id}@example.test`,
      ]);
    }
    await pool.query(
      "INSERT INTO agent_config (id,user_id,organization_id,name,visibility) VALUES ($1,$2,$3,'shared','public')",
      [agentConfigId, owner, crypto.randomUUID()],
    );

    await repository.unpin(target);
    expect(await rows()).toHaveLength(0);
    const pins = await Promise.all(Array.from({ length: 8 }, () => repository.pin(target)));
    expect(new Set(pins.map((date) => date.getTime())).size).toBe(1);
    const initial = await rows();
    expect(initial).toHaveLength(1);
    expect(initial[0].pinned_at).toEqual(pins[0]);
    expect(await repository.pin(target)).toEqual(pins[0]);
    expect(await rows()).toEqual(initial);

    await repository.unpin(target);
    const cleared = await rows();
    expect(cleared[0].updated_at.getTime()).toBeGreaterThan(initial[0].updated_at.getTime());
    expect(cleared).toEqual([{ ...initial[0], pinned_at: null, updated_at: expect.any(Date) }]);
    await repository.unpin(target);
    expect(await rows()).toEqual(cleared);
    const pinnedAt = await repository.pin(target);
    expect(pinnedAt.getTime()).toBeGreaterThan(pins[0]!.getTime());
    expect((await rows())[0].id).toBe(initial[0].id);

    const agentConfigIds = [agentConfigId];
    expect(await repository.listPins({ organizationId, userId, agentConfigIds })).toEqual(
      new Map([[agentConfigId, pinnedAt]]),
    );
    expect((await repository.listPins({ organizationId, userId, agentConfigIds: [crypto.randomUUID()] })).size).toBe(0);
    for (const peer of [otherUser, otherOrg]) {
      expect(
        (await repository.listPins({ organizationId: peer.organizationId, userId: peer.userId, agentConfigIds })).size,
      ).toBe(0);
      await repository.pin(peer);
    }
    await repository.unpin(target);
    expect((await rows()).filter((row) => row.pinned_at !== null)).toHaveLength(2);
    await pool.query('DELETE FROM "user" WHERE id=$1', [userId]);
    expect(await rows()).toHaveLength(1);
    await pool.query("DELETE FROM agent_config WHERE id=$1", [agentConfigId]);
    expect(await rows()).toHaveLength(0);
    // 授权查询通过后智能体可能被另一事务删除，写入阶段也要返回同一资源错误。
    await expect(repository.pin(otherUser)).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    resetAllStubs();
    try {
      await pool.query('DELETE FROM "user" WHERE id IN ($1,$2)', [owner, userId]);
    } finally {
      await pool.end();
    }
  }
});
