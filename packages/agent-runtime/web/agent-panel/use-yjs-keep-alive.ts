import { useEffect } from "react";
import type { ChatWsConnectionState } from "../hooks/chat-visible-reconnect";
import type { createYjsWs } from "../yjs/yjs-ws";

/** 连接存活期间维持页面心跳；换 socket 或页面不可见时由 cleanup 停止旧定时器。 */
export function useYjsKeepAlive(
  wsRef: { current: ReturnType<typeof createYjsWs> | null },
  pageVisible: boolean,
  connectionState: ChatWsConnectionState,
) {
  useEffect(() => {
    if (!pageVisible || connectionState !== "connected") return;
    const ws = wsRef.current;
    if (!ws?.isConnected()) return;
    const interval = setInterval(() => {
      if (!ws.isConnected()) {
        clearInterval(interval);
        return;
      }
      ws.send({ type: "keep_alive" });
    }, 30_000);
    return () => clearInterval(interval);
  }, [pageVisible, connectionState, wsRef]);
}
