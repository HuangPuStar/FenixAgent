/** 侧栏轮询与领域操作由此编排，展开状态留在 AgentTree，以便排序时按智能体 ID 保留。 */
import {
  type EnvironmentDetail,
  type EnvironmentInstanceInfo,
  envApi,
} from "@fenix/agent-runtime/web/api/environments";
import { instanceApi } from "@fenix/agent-runtime/web/api/instances";
import { getRunningInstances } from "@fenix/ui-components/agent-tree/agent-tree-model";
import { ApiError, unwrap } from "@fenix/web-runtime/api/request";
import { orgSessionHeaders } from "@fenix/web-runtime/contexts/org-session";
import { dispatchConfigChange, useConfigChangeListener } from "@fenix/web-runtime/lib/config-events";
import type { AgentInfo } from "@fenix/web-runtime/types/config";
import { useRequest } from "ahooks";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { agentApi } from "../api/agents";
import { AGENTS_NS } from "../i18n/namespace";
import { agentEntryError, errorMessage } from "../lib/error-message";

/** 树节点：一个 agent 配置 + 它当前绑定的环境与实例。 */
export interface AgentSidebarTreeNode {
  agent: AgentInfo;
  pinnedAt: string | null;
  environment: EnvironmentDetail | null;
  instances: EnvironmentInstanceInfo[];
}

// 接口返回统一的 UTC ISO 时间。未置顶项比较相等，保留服务端原始顺序。
function comparePins(a: AgentSidebarTreeNode, b: AgentSidebarTreeNode) {
  if (!a.pinnedAt) return b.pinnedAt ? 1 : 0;
  if (!b.pinnedAt) return -1;
  return b.pinnedAt.localeCompare(a.pinnedAt) || a.agent.id.localeCompare(b.agent.id);
}

interface UseAgentSidebarTreeOptions {
  /** 当前组织 id；未就绪时保持 `ready: false`，不发起请求。 */
  orgId: string;
  /**
   * 选中实例的回调。第三个形参虽然叫 `sessionId`（沿用宿主路由段与 `DefaultAppShell` 的既有叫法），
   * 实际传的是 **instanceUid**；`null` 表示只到 agent 级路由。理由见 `runEnter` 调用点。
   */
  onSelectInstance: (instanceId: string, envId: string, sessionId: string | null) => void;
  /** 删除智能体后回调被一并清理的环境 id，宿主用它把已删除环境的聊天面板收起。 */
  onDeleteAgentEnvironments?: (environmentIds: string[]) => void;
}

/** 由容器按用户和组织隔离每棵侧栏树的请求生命周期。 */
export function useAgentSidebarTree({
  orgId,
  onSelectInstance,
  onDeleteAgentEnvironments,
}: UseAgentSidebarTreeOptions) {
  const { t } = useTranslation(AGENTS_NS);

  // 多实例重启选择弹窗状态
  const [restartDialogOpen, setRestartDialogOpen] = useState(false);
  const [restartTargetNode, setRestartTargetNode] = useState<AgentSidebarTreeNode | null>(null);
  const [selectedRestartInstances, setSelectedRestartInstances] = useState<Set<string>>(new Set());
  const [deleteTarget, setDeleteTarget] = useState<AgentInfo | null>(null);

  // 进入/重启/停止操作的标识追踪：记录正在操作的目标及操作类型
  const [enteringTargetId, setEnteringTargetId] = useState<string | null>(null);
  const [pendingInstanceId, setPendingInstanceId] = useState<{ id: string; type: "restart" | "stop" } | null>(null);

  const listRequest = useRef<AbortController | null>(null);
  const pinRequests = useRef(new Map<string, AbortController>());
  const [pendingPinIds, setPendingPinIds] = useState(new Set<string>());
  const confirmedSinceRead = useRef(new Map<string, string | null>());

  useEffect(() => {
    const writes = pinRequests.current;
    return () => {
      listRequest.current?.abort();
      for (const controller of writes.values()) controller.abort();
    };
  }, []);

  // 刷新与轮询共享快照，只有最新一次成功的读取可以替换删除操作所需的全量环境映射。
  const { data, loading, error, refresh, mutate } = useRequest(
    async () => {
      listRequest.current?.abort();
      const controller = new AbortController();
      listRequest.current = controller;
      confirmedSinceRead.current.clear();
      // 多标签页可停留在不同组织，智能体与实例必须取自同一个组织快照。
      const options = { headers: orgSessionHeaders(orgId), signal: controller.signal };
      const [agentsResult, envs] = await Promise.all([
        unwrap(agentApi.list(options)),
        unwrap(envApi.list(undefined, options)),
      ]);
      controller.signal.throwIfAborted();

      const agents = Array.isArray(agentsResult.agents) ? agentsResult.agents : [];

      // 过滤内置智能体
      const userAgents = agents.filter((agent) => !agent.builtIn);

      // 建立 agentConfigId → environment 映射
      const envByConfigId = new Map<string, EnvironmentDetail>();
      // 同步刷新 environmentId → agentConfigId 全量映射（含同一 agent 的多个环境）
      const envConfigMap = new Map<string, string>();
      for (const env of envs) {
        const configId = env.agentConfigId;
        if (configId) {
          envByConfigId.set(configId, env);
          if (env.id) envConfigMap.set(env.id, configId);
        }
      }

      // 构建 tree nodes
      const nodes: AgentSidebarTreeNode[] = userAgents.map(({ pinnedAt, ...agent }) => ({
        agent,
        pinnedAt,
        environment: envByConfigId.get(agent.id) ?? null,
        instances: [],
      }));

      // 加载有活跃实例的 environment 的 instances
      const activeEnvs = envs.filter((env) => (env.instancesCount ?? 0) > 0);
      if (activeEnvs.length > 0) {
        const results = await Promise.allSettled(
          activeEnvs.map((env) => unwrap(envApi.listInstances({ id: env.id }, options))),
        );
        const instMap: Record<string, EnvironmentInstanceInfo[]> = {};
        activeEnvs.forEach((env, i) => {
          const result = results[i];
          if (result.status === "fulfilled") {
            instMap[env.id] = result.value.instances ?? [];
          }
        });

        for (const node of nodes) {
          if (node.environment) {
            node.instances = instMap[node.environment.id] ?? [];
          }
        }
      }

      return { nodes, envConfigMap };
    },
    {
      pollingInterval: 15_000,
      refreshDeps: [orgId],
      ready: !!orgId,
      loadingDelay: 300,
      onSuccess: () => {
        // ahooks 的 cancel 会同时停止轮询。让旧读取正常结束，仅合并发起后已确认的偏好。
        if (confirmedSinceRead.current.size) applyConfirmedPins();
      },
    },
  );

  // 监听配置变更事件，agents 变更时立即刷新
  useConfigChangeListener(
    (module) => {
      if (module === "agents") refresh();
    },
    [refresh],
  );

  const treeNodes = useMemo(() => data?.nodes.slice().sort(comparePins) ?? [], [data]);
  const showInitialLoading = !data && !error && !!orgId;

  function applyConfirmedPins() {
    const pins = confirmedSinceRead.current;
    mutate(
      (snapshot) =>
        snapshot && {
          ...snapshot,
          nodes: snapshot.nodes.map((node) =>
            pins.has(node.agent.id) ? { ...node, pinnedAt: pins.get(node.agent.id) ?? null } : node,
          ),
        },
    );
  }

  // 不同卡片允许独立提交，同一个 manual useRequest 会丢弃前一次请求的成功和失败回调。
  async function setPinned(id: string, pinned: boolean) {
    const writes = pinRequests.current;
    if (writes.has(id)) return;
    const controller = new AbortController();
    writes.set(id, controller);
    setPendingPinIds(new Set(writes.keys()));
    try {
      const { pinnedAt } = await unwrap(
        agentApi.setPinned(id, pinned, { headers: orgSessionHeaders(orgId), signal: controller.signal }),
      );
      if (controller.signal.aborted) return;
      confirmedSinceRead.current.set(id, pinnedAt);
      applyConfirmedPins();
    } catch (err) {
      if (controller.signal.aborted) return;
      console.error("Failed to update agent pin", id, err);
      toast.error(t("pinFailed"), { description: errorMessage(err) ?? undefined });
      // 超时时写入可能已经生效，只重新读取，不重发写入。
      if (err instanceof ApiError && err.code === "NETWORK_ERROR") refresh();
    } finally {
      writes.delete(id);
      if (!controller.signal.aborted) setPendingPinIds(new Set(writes.keys()));
    }
  }

  // ---- 进入智能体（manual useRequest）----
  const { run: runEnter, loading: entering } = useRequest(
    async (node: AgentSidebarTreeNode, opts?: { instanceUid?: string; spawnNew?: boolean }) => {
      const { agent, environment } = node;
      const { instanceUid, spawnNew } = opts ?? {};
      setEnteringTargetId(agent.id);

      let envId = environment?.id;

      // 没有 environment，自动创建
      if (!envId) {
        const newEnv = await unwrap(
          envApi.create({
            name: `env-${agent.id.slice(0, 8)}`,
            agentConfigId: agent.id,
            autoStart: true,
          }),
        );
        envId = newEnv.id;
        if (!envId) {
          throw new Error("Failed to create environment");
        }
        // 刷新数据以关联新建的 environment
        await refresh();
      }

      let enterResult: { instanceUid: string; environmentId: string };

      if (spawnNew) {
        const spawned = await unwrap(instanceApi.spawn({ environmentId: envId }));
        enterResult = await unwrap(envApi.enter({ id: envId }, { instanceUid: spawned.instanceUid }));
      } else {
        enterResult = await unwrap(envApi.enter({ id: envId }, instanceUid ? { instanceUid } : undefined));
      }

      // enter 已确保运行态就绪；同实例的缓存面板不会因导航重新挂载，需显式恢复其断开的连接。
      window.dispatchEvent(
        new window.CustomEvent("agent:entered", {
          detail: { envId: enterResult.environmentId ?? envId, instanceUid: enterResult.instanceUid },
        }),
      );

      // 第三个实参是 **instanceUid**，不是 DB/ACP 会话 id（形参名 `sessionId` 是历史遗留叫法）。
      // 该值落到宿主 URL 段 `/agent/chat/{environmentId}/{instanceUid}`，下游有两处硬约束：
      //   ① `use-chat-panel-runtime` 把它当 WS query 的 `instanceUid`，服务端 `routes/acp/index.ts`
      //      用 `createDeterministicRcsSessionId(agentId, userId, instanceUid)` 反推期望的 rcsSessionId，
      //      不一致直接以 4003 关闭——所以派生前缀只能是 instanceUid，客户端与它同源才连得上；
      //   ② 侧边栏以 `inst.instanceUid === selectedInstanceId` 判定高亮。
      // YJS doc 隔离与刷新可达性因此都由 instanceUid 承担：不同实例 = 不同 rcsSessionId = 不同 Doc；
      // 刷新带回同一 instanceUid 即回到同一份 Doc。改传 DB 会话 id 会让 ① 的实例定位失效、② 全部失配。
      onSelectInstance(enterResult.instanceUid, enterResult.environmentId ?? envId, enterResult.instanceUid);

      // 刷新列表以展示新实例
      refresh();
    },
    {
      manual: true,
      onFinally: () => setEnteringTargetId(null),
      onError: (err) => {
        // 失败提示必须带上服务端信封原文（`unwrap()` 抛出的 `ApiError.message`）：只上屏固定文案会让
        // 用户与测试都拿不到后端故障原因；原始 error 对象同时进日志，留下可查的诊断上下文。
        console.error("Failed to enter instance:", err);
        const notice = agentEntryError(err, t);
        toast.error(notice.title, {
          description: notice.description,
          duration: notice.description ? 10000 : undefined,
        });
      },
    },
  );

  // ---- 重启实例（manual useRequest）----
  const { run: runRestart, loading: restarting } = useRequest(
    async (node: AgentSidebarTreeNode, instance: EnvironmentInstanceInfo) => {
      const envId = node.environment?.id;
      if (!envId) throw new Error("No environment found for restart");

      setPendingInstanceId({ id: instance.instanceUid, type: "restart" });

      await unwrap(instanceApi.restart({ id: instance.instanceUid }));

      // 通知 ChatPanel 重新连接（事件名是聊天容器与本模块之间的既有契约，改名要同批改消费方）
      window.dispatchEvent(
        new window.CustomEvent("agent:reconnect", { detail: { envId, instanceUid: instance.instanceUid } }),
      );

      await refresh();
      toast.success(t("restartSuccess"));
    },
    {
      manual: true,
      onFinally: () => setPendingInstanceId(null),
      onError: (err) => {
        console.error("Failed to restart instance:", err);
        toast.error(t("restartFailed", { message: (err as Error).message }));
      },
    },
  );

  // ---- 停止实例（manual useRequest）----
  const { run: runStop, loading: _stopping } = useRequest(
    async (instanceId: string) => {
      setPendingInstanceId({ id: instanceId, type: "stop" });

      await unwrap(instanceApi.stop({ id: instanceId }));
      await refresh();
      toast.success(t("stopSuccess"));
    },
    {
      manual: true,
      onFinally: () => setPendingInstanceId(null),
      onError: (err) => {
        console.error("Failed to stop instance:", err);
        toast.error(t("stopInstanceFailed", { message: (err as Error).message }));
      },
    },
  );

  // ---- 删除智能体（manual useRequest）----
  const { run: runDeleteAgent, loading: deleting } = useRequest(
    async (agent: AgentInfo) => {
      const deletingEnvironmentIds = [...(data?.envConfigMap.entries() ?? [])]
        .filter(([, agentConfigId]) => agentConfigId === agent.id)
        .map(([environmentId]) => environmentId);

      await unwrap(agentApi.delete(agent.id));
      toast.success(t("deleteSuccess"));
      onDeleteAgentEnvironments?.(deletingEnvironmentIds);

      // 通知其它页面（如智能体管理页）刷新列表
      dispatchConfigChange("agents");
      await refresh();
    },
    {
      manual: true,
      onFinally: () => setDeleteTarget(null),
      onError: (err) => {
        console.error("Failed to delete agent:", err);
        toast.error(t("deleteFailed", { message: (err as Error).message }));
      },
    },
  );

  // ---- 批量重启辅助函数 ----
  const handleRestartAgent = (node: AgentSidebarTreeNode) => {
    const running = getRunningInstances(node.instances);
    if (running.length === 0) {
      toast.info(t("noInstancesToRestart"));
      return;
    }
    if (running.length === 1) {
      runRestart(node, running[0]);
      return;
    }
    setRestartTargetNode(node);
    setSelectedRestartInstances(new Set(running.map((instance) => instance.instanceUid)));
    setRestartDialogOpen(true);
  };

  const handleRestartConfirm = async () => {
    if (!restartTargetNode) return;
    const running = getRunningInstances(restartTargetNode.instances);
    const targets = running.filter((instance) => selectedRestartInstances.has(instance.instanceUid));
    setRestartDialogOpen(false);
    // 逐个重启选中实例；onError 已处理 toast 通知
    for (const instance of targets) {
      try {
        await runRestart(restartTargetNode, instance);
      } catch {
        // onError 已弹出 toast，此处仅阻止异常中断循环
      }
    }
    setRestartTargetNode(null);
  };

  return {
    treeNodes,
    loading,
    showInitialLoading,
    initialError: data ? undefined : error,
    refresh,
    pendingPinIds,
    setPinned,
    runEnter,
    entering,
    enteringTargetId,
    runRestart,
    restarting,
    pendingInstanceId,
    runStop,
    runDeleteAgent,
    deleting,
    handleRestartAgent,
    handleRestartConfirm,
    restartDialogOpen,
    setRestartDialogOpen,
    restartTargetNode,
    selectedRestartInstances,
    setSelectedRestartInstances,
    deleteTarget,
    setDeleteTarget,
  };
}
