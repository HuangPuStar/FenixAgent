import { Button } from "@fenix/ui-components/ui/button";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AGENT_CHAT_NS } from "../i18n/namespace";
import type { PreservedPrompt } from "./chat-panel-runtime-types";

/** 输入恢复由用户确认目标；结果未知时仅提示核对，避免重复副作用。 */
export function PromptRecovery({
  prompt,
  retry,
  dismiss,
  disabled,
}: {
  prompt: PreservedPrompt;
  retry: () => void;
  dismiss: () => void;
  disabled: boolean;
}) {
  const { t } = useTranslation(AGENT_CHAT_NS);
  return (
    <div role="status" className="mx-4 mt-3 rounded-md border p-3 text-sm">
      {prompt.outcomeUnknown ? (
        <div className="flex items-start justify-between gap-2">
          <p>{t("promptRecoveryUnknown")}</p>
          <Button
            size="icon-sm"
            variant="ghost"
            className="-mt-1 -mr-1 text-muted-foreground"
            aria-label={t("promptRecoveryClose")}
            title={t("promptRecoveryClose")}
            onClick={dismiss}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      ) : (
        <>
          <p>{t("promptRecoverySaved")}</p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" disabled={disabled} onClick={retry}>
              {t("promptRecoverySendCurrent")}
            </Button>
            <Button size="sm" variant="outline" onClick={dismiss}>
              {t("promptRecoveryDiscard")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
