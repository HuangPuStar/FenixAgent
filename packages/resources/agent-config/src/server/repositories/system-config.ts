import { systemConfig } from "@fenix/agent-config/db";
import { asc, inArray, sql } from "drizzle-orm";
import { type AgentConfigDatabase, getAgentConfigDatabase } from "../db";

type Values = Record<string, string>;

/** 固定键集合由服务端指定，事务中始终按键序锁定，防止交错更新。 */
export function systemConfigRepository(
  keys: readonly string[],
  database: () => AgentConfigDatabase = getAgentConfigDatabase,
) {
  const ordered = [...keys].sort();
  async function read(db: AgentConfigDatabase, lock: boolean) {
    const query = db
      .select({ key: systemConfig.key, value: systemConfig.value })
      .from(systemConfig)
      .where(inArray(systemConfig.key, ordered))
      .orderBy(asc(systemConfig.key));
    const rows = await (lock ? query.for("update") : query);
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  }
  return {
    read: () => read(database(), false),
    replace: (encode: (current: Values) => Values) =>
      database().transaction(async (tx) => {
        const next = encode(await read(tx, true));
        // 首次保存没有行可锁，唯一键与整组 upsert 保证读者只看到完整的一组。
        await tx
          .insert(systemConfig)
          .values(ordered.map((key) => ({ key, value: next[key] })))
          .onConflictDoUpdate({
            target: systemConfig.key,
            set: { value: sql`excluded.value`, updatedAt: sql`clock_timestamp()` },
          });
        return next;
      }),
  };
}
