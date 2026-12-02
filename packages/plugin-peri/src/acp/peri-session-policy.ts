import type * as acp from "@agentclientprotocol/sdk";
import type { SessionOperationsFactory } from "acp-link/session-operations";
import { PeriSessionActivity } from "./peri-session-activity";
import { PeriSessionLifecycle } from "./peri-session-lifecycle";

/** 为一个 Peri runtime 装配会话策略；本地和远端使用相同规则，其他引擎不受影响。 */
export function createPeriSessionPolicy() {
  const activity = new PeriSessionActivity();
  let currentConnection: acp.ClientSideConnection | undefined;
  const createSessionOperations: SessionOperationsFactory = (readState) =>
    new PeriSessionLifecycle(() => ({ ...readState(), sessionActivity: activity }));
  return {
    createSessionOperations,
    onAgentNotification: (method: string, params: Record<string, unknown>) => activity.observe(method, params),
    adaptConnection(connection: acp.ClientSideConnection): acp.ClientSideConnection {
      currentConnection = connection;
      activity.clear();
      void connection.closed.then(() => {
        if (currentConnection === connection) activity.clear();
      });
      return connection;
    },
  };
}
