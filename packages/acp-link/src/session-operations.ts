import type * as acp from "@agentclientprotocol/sdk";
import type { AgentCapabilities } from "./types";

/** 引擎策略读取当前物理连接；连接替换后旧请求不能继续执行。 */
export interface SessionOperationState {
  connection: acp.ClientSideConnection | null;
  agentCapabilities: AgentCapabilities | null;
  sessionId?: string | null;
}

/** 通用请求上下文；引擎策略在实际执行时校验调用方并恢复协议状态。 */
export interface SessionOperationOptions {
  cwd: string;
  assertCurrent?: () => void;
  beforeResume?: () => void;
  onResume?: (result: acp.ResumeSessionResponse) => void;
}

/** 引擎可注入自己的会话准入规则，通用 relay 不推断厂商生命周期语义。 */
export interface SessionOperations {
  /** 执行会话创建或切换；新建尚无目标 ID，使用 null。 */
  run<T>(
    target: string | null,
    operation: (connection: acp.ClientSideConnection) => Promise<T>,
    options?: SessionOperationOptions,
  ): Promise<T>;
  /** 执行完整回复，供引擎保护其会话占用期。 */
  prompt(
    sessionId: string,
    operation: (connection: acp.ClientSideConnection) => Promise<acp.PromptResponse>,
    options: SessionOperationOptions,
  ): Promise<acp.PromptResponse>;
  /** 在指定会话执行短控制，允许引擎恢复必要的连接状态。 */
  withSession<T>(
    sessionId: string,
    operation: (connection: acp.ClientSideConnection) => Promise<T>,
    options: SessionOperationOptions,
  ): Promise<T>;
  /** 返回 true 表示已在本地取消排队回复，无需向 Agent 投递取消。 */
  cancelQueued(sessionId: string): boolean;
  /** 会话删除后释放策略持有的会话状态。 */
  forget(sessionId: string): void;
}

/** 按连接创建引擎会话策略；未注入时保持原来的 SDK 直通行为。 */
export type SessionOperationsFactory = (readState: () => SessionOperationState) => SessionOperations;

/** 默认 relay 不排队、不关闭或恢复会话；生命周期策略只由具体引擎注入。 */
export function createSessionOperations(
  readState: () => SessionOperationState,
  factory?: SessionOperationsFactory,
): SessionOperations {
  if (factory) return factory(readState);
  const execute = <T>(
    operation: (connection: acp.ClientSideConnection) => Promise<T>,
    options?: SessionOperationOptions,
  ): Promise<T> => {
    const connection = readState().connection;
    if (!connection) return Promise.reject(new Error("Not connected to agent"));
    options?.assertCurrent?.();
    return operation(connection);
  };
  return {
    run: (_target, operation, options) => execute(operation, options),
    prompt: (_sessionId, operation, options) => execute(operation, options),
    withSession: (_sessionId, operation, options) => execute(operation, options),
    cancelQueued: () => false,
    forget: () => {},
  };
}
