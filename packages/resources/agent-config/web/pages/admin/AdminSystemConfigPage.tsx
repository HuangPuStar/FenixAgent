import { DEFAULT_GENERATION_URL, normalizeBaseUrl } from "@fenix/agent-config";
import { AdminKeyGate } from "@fenix/ui-components/config/AdminKeyGate";
import { LabeledField } from "@fenix/ui-components/config/LabeledField";
import { Badge } from "@fenix/ui-components/ui/badge";
import { Button } from "@fenix/ui-components/ui/button";
import { Card } from "@fenix/ui-components/ui/card";
import { Input } from "@fenix/ui-components/ui/input";
import { Spinner } from "@fenix/ui-components/ui/spinner";
import { ApiError } from "@fenix/web-runtime/api/request";
import { useAdminKeyGate } from "@fenix/web-runtime/hooks/use-admin-key-gate";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRequest } from "ahooks";
import type { TFunction } from "i18next";
import { CircleCheck, Plug, Save, Sparkles, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod/v4";
import { type GenerationConfigView, systemConfigApi } from "../../api/system-config";
import { AGENTS_NS } from "../../i18n/namespace";

function canKeepKey(view: GenerationConfigView, baseUrl: string) {
  return view.source === "database" && view.configured && view.hasApiKey && normalizeBaseUrl(baseUrl) === view.baseUrl;
}

function errorText(error: Error, t: TFunction) {
  return error instanceof ApiError
    ? t(`systemConfig.errors.${error.code}`, { defaultValue: error.message })
    : error.message;
}

/** 系统配置受独立的管理密钥保护，不沿用普通组织会话。 */
export function AdminSystemConfigPage() {
  const { t } = useTranslation(AGENTS_NS);
  const gate = useAdminKeyGate(t("systemConfig.gateError"));
  return (
    <AdminKeyGate
      unlocked={gate.unlocked}
      error={gate.error}
      onUnlock={gate.unlock}
      title={t("systemConfig.gateTitle")}
      description={t("systemConfig.gateDescription")}
      inputPlaceholder={t("systemConfig.gateInput")}
      submitLabel={t("systemConfig.gateSubmit")}
    >
      <SystemConfig onAuthFailure={gate.fail} />
    </AdminKeyGate>
  );
}

function SystemConfig({ onAuthFailure }: { onAuthFailure: () => void }) {
  const { t } = useTranslation(AGENTS_NS);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const handleError = (error: Error) => {
    if (error instanceof ApiError && error.code === "UNAUTHORIZED") onAuthFailure();
  };
  const query = useRequest(
    () => {
      active.current?.abort();
      active.current = new AbortController();
      return systemConfigApi.read(active.current.signal);
    },
    { onError: handleError },
  );
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4 sm:p-8">
      <h1 className="text-2xl font-semibold tracking-tight">{t("systemConfig.title")}</h1>
      {query.loading ? (
        <Spinner label={t("systemConfig.loading")} variant="panel" />
      ) : query.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
          {errorText(query.error, t)}
          <Button variant="outline" onClick={query.refresh}>
            {t("systemConfig.retry")}
          </Button>
        </div>
      ) : (
        query.data && <GenerationForm view={query.data} onError={handleError} onSaved={query.mutate} />
      )}
    </div>
  );
}

function initialValues(view: GenerationConfigView) {
  return { model: view.model, baseUrl: view.baseUrl, apiKey: "" };
}

interface GenerationFormProps {
  view: GenerationConfigView;
  onError: (error: Error) => void;
  onSaved: (view: GenerationConfigView) => void;
}

function GenerationForm({ view, onSaved, onError }: GenerationFormProps) {
  const { t } = useTranslation(AGENTS_NS);
  const formSchema = z
    .object({
      baseUrl: z.string().refine((value) => normalizeBaseUrl(value) !== null, t("systemConfig.invalidUrl")),
      model: z.string().trim().min(1, t("systemConfig.modelRequired")),
      apiKey: z.string().trim(),
    })
    .refine((values) => !!values.apiKey || canKeepKey(view, values.baseUrl), {
      path: ["apiKey"],
      message: t("systemConfig.keyRequired"),
    });
  type FormValues = z.infer<typeof formSchema>;
  const form = useForm<FormValues>({
    mode: "onTouched",
    defaultValues: initialValues(view),
    resolver: zodResolver(formSchema),
  });
  const { errors } = form.formState;
  const baseUrl = form.watch("baseUrl");
  const target = normalizeBaseUrl(baseUrl);
  const keepKey = canKeepKey(view, baseUrl);
  const [feedback, setFeedback] = useState<"tested" | "saved" | Error>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  // ahooks 会保留最后一次调用参数，密钥仅从当前表单读取，不作为 run 参数传递。
  const mutation = useRequest(
    async (action: "save" | "test") => {
      const controller = new AbortController();
      active.current = controller;
      if (!(await form.trigger(undefined, { shouldFocus: true })) || controller.signal.aborted) return;
      const values = form.getValues();
      const apiKey = values.apiKey.trim();
      const body = { model: values.model.trim(), baseUrl: values.baseUrl.trim(), ...(apiKey ? { apiKey } : {}) };
      if (action === "save") return systemConfigApi.save(body, controller.signal);
      return systemConfigApi.test(body, controller.signal);
    },
    {
      manual: true,
      onSuccess: (result) => {
        if (!result) return;
        if ("ok" in result) {
          setFeedback("tested");
        } else {
          onSaved(result);
          form.reset(initialValues(result));
          setFeedback("saved");
        }
      },
      onError: (error) => {
        onError(error);
        setFeedback(error);
      },
      onFinally: () => {
        active.current = null;
      },
    },
  );
  function run(action: "save" | "test") {
    if (active.current || (action === "save" && !view.encryptionReady)) return;
    setFeedback(undefined);
    mutation.run(action);
  }
  const busy = mutation.loading;
  const pending = busy ? mutation.params[0] : undefined;
  const keyHint = keepKey
    ? t("systemConfig.keepKey")
    : view.source === "database" && view.configured
      ? t("systemConfig.changeKey")
      : t("systemConfig.enterKey");

  return (
    <Card className="gap-0 overflow-hidden py-0 shadow-none">
      <header className="space-y-3 border-b p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Sparkles className="size-5 text-brand" aria-hidden="true" />
            {t("systemConfig.generation")}
          </h2>
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            {t(`systemConfig.source.${view.source}`)}
            <Badge variant={view.configured ? "secondary" : "outline"}>
              {view.configured && <CircleCheck aria-hidden="true" />}
              {view.configured ? t("systemConfig.configured") : t("systemConfig.unconfigured")}
            </Badge>
          </div>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">{t("systemConfig.scope")}</p>
      </header>
      <form
        noValidate
        aria-busy={busy}
        autoComplete="off"
        onInput={() => setFeedback(undefined)}
        onSubmit={(event) => {
          event.preventDefault();
          run("save");
        }}
      >
        <div className="space-y-5 p-6">
          {view.source === "environment" && (
            <div className="flex items-start gap-2 rounded-md bg-muted p-3 text-sm leading-relaxed">
              <TriangleAlert className="mt-1 size-4 shrink-0" aria-hidden="true" />
              <p>{t("systemConfig.deprecated")}</p>
            </div>
          )}
          {view.source === "database" && !view.configured && (
            <p role="alert" className="text-sm text-destructive">
              {t("systemConfig.broken")}
            </p>
          )}
          {!view.encryptionReady && (
            <p role="alert" className="break-words text-sm text-destructive">
              {t("systemConfig.errors.ENCRYPTION_UNAVAILABLE")}
            </p>
          )}
          <LabeledField label={t("systemConfig.baseUrl")} htmlFor="generation-base">
            <Input
              {...form.register("baseUrl", {
                deps: "apiKey",
                onChange: (event) => {
                  if (form.getValues("apiKey") && normalizeBaseUrl(event.target.value) !== target)
                    form.resetField("apiKey");
                },
              })}
              id="generation-base"
              inputMode="url"
              placeholder={DEFAULT_GENERATION_URL}
              readOnly={busy}
              spellCheck={false}
              aria-invalid={!!errors.baseUrl}
              aria-describedby="generation-base-hint"
            />
            <p
              id="generation-base-hint"
              className={errors.baseUrl ? "text-xs text-destructive" : "break-all text-xs text-muted-foreground"}
              role={errors.baseUrl ? "alert" : undefined}
            >
              {errors.baseUrl?.message ??
                (target !== null
                  ? t("systemConfig.destination", { url: target === "" ? DEFAULT_GENERATION_URL : target })
                  : t("systemConfig.invalidUrl"))}
            </p>
          </LabeledField>
          <LabeledField label={t("systemConfig.model")} htmlFor="generation-model">
            <Input
              {...form.register("model")}
              id="generation-model"
              required
              readOnly={busy}
              spellCheck={false}
              aria-invalid={!!errors.model}
              aria-describedby="generation-model-hint"
            />
            <p
              id="generation-model-hint"
              className={errors.model ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
              role={errors.model ? "alert" : undefined}
            >
              {errors.model?.message ?? t("systemConfig.modelHint")}
            </p>
          </LabeledField>
          <LabeledField label={t("systemConfig.apiKey")} htmlFor="generation-key">
            <Input
              {...form.register("apiKey")}
              type="password"
              id="generation-key"
              autoComplete="new-password"
              required={!keepKey}
              readOnly={busy}
              aria-invalid={!!errors.apiKey}
              aria-describedby="generation-key-hint"
            />
            <p
              id="generation-key-hint"
              className={errors.apiKey ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
              role={errors.apiKey ? "alert" : undefined}
            >
              {errors.apiKey?.message ?? keyHint}
            </p>
          </LabeledField>
          {feedback instanceof Error && (
            <p role="alert" className="text-sm text-destructive">
              {errorText(feedback, t)}
            </p>
          )}
          {typeof feedback === "string" && (
            <p role="status" className="flex items-center gap-2 text-sm text-primary">
              <CircleCheck aria-hidden="true" className="size-4" />
              {t(`systemConfig.${feedback}`)}
            </p>
          )}
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-4 border-t bg-muted/20 px-6 py-4">
          <p id="generation-cost" className="min-w-40 flex-1 text-xs leading-relaxed text-muted-foreground">
            {t("systemConfig.cost")}
          </p>
          <div className="flex flex-wrap gap-3">
            <Button variant="outline" disabled={busy} aria-describedby="generation-cost" onClick={() => run("test")}>
              {pending === "test" ? <Spinner size="xs" /> : <Plug aria-hidden="true" />}
              {pending === "test" ? t("systemConfig.testing") : t("systemConfig.test")}
            </Button>
            <Button type="submit" disabled={busy || !view.encryptionReady}>
              {pending === "save" ? <Spinner size="xs" /> : <Save aria-hidden="true" />}
              {pending === "save" ? t("systemConfig.saving") : t("systemConfig.save")}
            </Button>
          </div>
        </footer>
      </form>
    </Card>
  );
}
