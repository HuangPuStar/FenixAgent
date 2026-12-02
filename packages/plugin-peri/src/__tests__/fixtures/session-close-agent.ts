/** 用真实 stdio 协议模拟 Peri 5 的单连接会话准入，不替换 SDK 或 relay。 */
export {};

const supportsClose = !process.argv.includes("--legacy");
let rejectClose = process.argv.includes("--reject-close-once");
let currentSession: string | null = null;
let nextSession = 0;
let buffered = "";
let active: { sessionId: string; finish: (stopReason: string) => void } | undefined;

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffered += chunk;
  while (buffered.includes("\n")) {
    const newline = buffered.indexOf("\n");
    const request = JSON.parse(buffered.slice(0, newline));
    buffered = buffered.slice(newline + 1);
    const reply = (value: Record<string, unknown>) => {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...value })}\n`);
    };
    if (request.method === "initialize") {
      reply({
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, ...(supportsClose ? { close: {} } : {}) },
          },
        },
      });
      continue;
    }
    if (request.method === "session/close") {
      if (!supportsClose || rejectClose) {
        rejectClose = false;
        reply({ error: { code: -32603, message: "close refused" } });
      } else {
        active?.finish("cancelled");
        currentSession = null;
        reply({ result: {} });
      }
      continue;
    }
    if (["session/new", "session/load", "session/resume"].includes(request.method)) {
      const target = request.method === "session/new" ? null : request.params.sessionId;
      if (supportsClose && currentSession && currentSession !== target) {
        reply({ error: { code: -32010, message: "Close the current session before switching" } });
        continue;
      }
      currentSession = target ?? `ses-close-${++nextSession}`;
      reply({ result: { sessionId: currentSession, configOptions: [] } });
      continue;
    }
    if (request.method === "session/prompt") {
      const sessionId = currentSession;
      if (sessionId === null || request.params.sessionId !== sessionId) {
        reply({ error: { code: -32603, message: "session not attached" } });
      } else if (request.params.prompt?.some((block: { text?: string }) => block.text === "hold")) {
        const timer = setTimeout(() => finish("end_turn"), 150);
        const finish = (stopReason: string) => {
          clearTimeout(timer);
          active = undefined;
          reply({ result: { stopReason } });
        };
        active = { sessionId, finish };
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: currentSession,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "started" } },
            },
          })}\n`,
        );
      } else reply({ result: { stopReason: "end_turn" } });
      continue;
    }
    if (request.method === "session/cancel") {
      const prompt = active;
      if (prompt && prompt.sessionId === request.params.sessionId) prompt.finish("cancelled");
      if (request.id !== undefined) reply({ result: {} });
      continue;
    }
    reply({ error: { code: -32601, message: "Method not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
