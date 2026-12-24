import { AGENTS_NS } from "@fenix/agent-config/web/i18n";
import { ErrorFallback } from "@fenix/ui-components/ui/error-fallback";
import { Spinner } from "@fenix/ui-components/ui/spinner";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useTranslation } from "react-i18next";

const AdminSystemConfigPage = lazy(() =>
  import("@fenix/agent-config/web").then((module) => ({ default: module.AdminSystemConfigPage })),
);

export const Route = createFileRoute("/admin/system-config")({
  component: SystemConfigRoute,
});

function SystemConfigRoute() {
  const { t } = useTranslation(AGENTS_NS);
  return (
    <ErrorBoundary FallbackComponent={ErrorFallback} onError={(error) => console.error("[SystemConfig]", error)}>
      <Suspense fallback={<Spinner variant="screen" label={t("systemConfig.loading")} />}>
        <AdminSystemConfigPage />
      </Suspense>
    </ErrorBoundary>
  );
}
