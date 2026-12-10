import { useState } from "react";
import { getDocHubGenerations } from "../yjs/doc-hub";

export interface InitialSyncProof {
  docHubKey: string;
  acpSessionId: string | null;
  generation: string;
}

/** 正文证明按 scope、ACP 会话与同代双文档校验；任一维度变化都必须重新签发。 */
export function useTimelineSyncProof(docHubKey: string, rcsSessionKey: string | undefined) {
  const [proof, setProof] = useState<InitialSyncProof | null>(null);
  const hasCurrentProof = (acpSessionId: string | null) => {
    if (!proof || proof.docHubKey !== docHubKey || proof.acpSessionId !== acpSessionId) return false;
    const generations = getDocHubGenerations(docHubKey, rcsSessionKey);
    return [`chat:${rcsSessionKey}`, `session:${rcsSessionKey}`].every((docName) =>
      generations.some((doc) => doc.docName === docName && doc.generation === proof.generation),
    );
  };
  return { setProof, hasCurrentProof };
}
