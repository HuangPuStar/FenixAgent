/**
 * 文件预览器（从 apps/web 的 `agent-panel/preview/FileViewerPreview.tsx` 复制并纯化）。
 *
 * 依赖 `@open-file-viewer/core` + `@open-file-viewer/react` 渲染，配套两个本地插件
 * （`html-plugin` 渲染 HTML、`pdf-plugin` 懒加载官方 PDF.js 查看器），并按文件类型决定
 * 是否以 Blob 形式加载（保留原始字节数，见 `preview-source.ts`）。
 *
 * 纯化取舍：
 * 1. i18n：`NS.COMPONENTS` → 包内 `UI_COMPONENTS_NS`，文案键仍是 `fileTree.preview.*`，
 *    对应字典在 `web/i18n/locales/{en,zh}/uiComponents.json`。
 * 2. `buildPreviewUrl` 改为可选 prop：默认值仍指向源宿主的文件代理路由
 *    `/web/environments/<envId>/fs/<path>?preview=true`（见「已知限制」），
 *    宿主注入自己的实现即可完全解除路由耦合。
 * 3. 重试参数按 URL 是否已含 `?` 选择分隔符 —— 源实现硬编码 `&`，仅在默认构建器下成立，
 *    自定义构建器返回无 query 的 URL 时会拼出非法地址。
 * 4. `locale="zh-CN"` 与内置中文文案 `zhCNMessages` 改为「包内字典缺省 + props 覆盖」：缺省值随当前
 *    语言变化，`locale` / `messages` 仍是覆盖端口，宿主需要固定语言或注入自己的词表时照旧可用
 *    （见「已知限制」第 9 条）。
 * 5. 错误边界的兜底提示（源实现写死中文「预览组件加载失败」）纳入包内字典、由调用方按当前语言传入：
 *    它同样渲染给用户看，不再是「不随语言变化」的例外。
 * 6. `overrides.css` 与组件同目录，保留预览内容的边框和代码操作修正；工具栏由本组件提供。
 * 7. 取数函数 `fetchPreview` 为**必填 prop**（源实现在组件内直调全局 `fetch` 读宿主文件代理路由，
 *    并用 `= fetch` 作 `preview-source` 的默认参数）：本包不得依赖 `@fenix/web-runtime`，因此取数只能
 *    由宿主注入，且刻意不保留全局 `fetch` 兜底——兜底会让组件重新直连后端并自行拼 URL（§5.8）。
 * 8. 失败态只上屏本地化文案：`preview-source` 抛的是结构化的 `PreviewSourceError`，只带 `status`，
 *    其 `message` 是本地构造的诊断串（不是服务端错误信封），文案按当前语言取
 *    `fileTree.preview.loadFailed` / `loadFailedUnknown`，原始错误只进 `console.error`。
 * 9. 文档类（markdown / LaTeX）另行分流（2026-10-15）：markdown 仍走本预览器，但在
 *    `textPlugin` 之前插一层 `markdownMathPlugin()`（复用既有 markdown 渲染 + KaTeX 自动渲染）；
 *    `.tex` 交给 `DocumentPreview` → `latex-content.tsx`（`@open-file-viewer` 只把它当高亮源码，
 *    没有 LaTeX 结构渲染能力）。两者共用同一份状态边界（空文件 / 字节上限 / 源码回退）。
 */

import type { PreviewContext, PreviewLocale, PreviewMessages } from "@open-file-viewer/core";
import { imagePlugin, officePlugin, textPlugin } from "@open-file-viewer/core";
import { FileViewer } from "@open-file-viewer/react";
import type { TFunction } from "i18next";
import { Download, Maximize2, Minimize2, RefreshCw } from "lucide-react";
import type { ErrorInfo, ReactNode } from "react";
import { Component, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { UI_COMPONENTS_NS } from "../../i18n/namespace";
import { Button } from "../../ui/button";
import { ErrorFallback } from "../../ui/error-fallback";
import { Spinner } from "../../ui/spinner";
import { type PageFullscreenState, usePageFullscreen } from "../../ui/use-page-fullscreen";
import { DocumentPreview } from "./DocumentPreview";
import { htmlPreviewPlugin } from "./html-plugin";
import { markdownMathPlugin } from "./markdown-math-plugin";
import { pdfPreviewPlugin } from "./pdf-plugin";
import { readPdfTextSelection } from "./pdf-selection";
import {
  classifyFile,
  getPreviewMimeType,
  isDocumentCategory,
  loadByteAccuratePreviewSource,
  type PreviewFetch,
  PreviewSourceError,
  shouldLoadPreviewAsBlob,
  withWorkspaceFileExtension,
} from "./preview-source";

// 导入官方样式
import "@open-file-viewer/core/style.css";
// 第三方内容区域的样式覆盖。
import "./overrides.css";

import { SelectionContextMenu } from "../selection-context-menu";
import type { TextSelection } from "../text-selection";

export interface FileViewerPreviewProps {
  /** 环境标识；默认 URL 构建器用它拼宿主文件代理路由。 */
  envId: string;
  /** 隐藏面板不保留选区菜单。 */
  active?: boolean;
  onQuoteSelection?: (selection: TextSelection | null) => void;
  /** workspace 相对路径（同时用于展示文件名与推断 MIME）。 */
  filePath: string;
  /**
   * 预览 URL 构建器。缺省实现沿用源宿主的文件代理路由约定
   * （`/web/environments/<envId>/fs/<path>?preview=true`，见 README「已知限制」）——它只是字符串约定、
   * 不产生请求，**生产宿主仍必须注入自己的实现**（`apps/web/src/api/fs.ts` 的 `buildPreviewSourceUrl`），
   * 否则后端 URL 的拼装就落在了组件包里（§5.8）。
   */
  buildPreviewUrl?: (envId: string, filePath: string) => string;
  /**
   * 预览源文件的取数函数，**必填、无全局 `fetch` 兜底**（见 `PreviewFetch`）：预览 URL 指向后端文件代理
   * 路由，取数属后端调用，由宿主的域模块提供（`apps/web/src/api/fs.ts` 的 `readPreviewSource`）。
   * 文本类预览取字节与 HTML 预览的「源码」页都走它。
   *
   * **必须传稳定引用**（模块级函数或 `useCallback`）：它进的是取数 effect 的依赖，每次渲染换身份会导致
   * 文本类预览反复重取。域模块导出的函数天然满足；不要在 JSX 里写内联箭头函数。
   */
  fetchPreview: PreviewFetch;
  /** 宿主文件域负责下载原始文件，包含大小分流、错误反馈和取消。 */
  onDownload?: (path: string) => void;
  /** 下载准备中禁用重复触发，不影响预览内容加载。 */
  downloadPending?: boolean;
  /** 预览器内置文案。缺省按当前语言取包内字典（`fileTree.preview.messages.*`）；传值时整块覆盖。 */
  messages?: Partial<PreviewMessages>;
  /** 预览器 locale（第三方格式化与内置词典都按它取）。缺省跟随当前语言：`zh*` → `zh-CN`，其余 → `en-US`。 */
  locale?: PreviewLocale;
  /** 宿主文件操作，与下载和全屏共用右上角工具栏。 */
  toolbarActions?: ReactNode;
  /** 工作台在预览与编辑之间共享的全屏状态。 */
  fullscreenState?: PageFullscreenState;
}

/**
 * 默认预览 URL 构建器（逐字保留源实现）。
 *
 * 按路径段分别 encodeURIComponent，避免中文等非 ASCII 字符在浏览器→Vite 代理→后端
 * 的链路上产生编码歧义。分隔符 / 不编码，保持路径结构。
 *
 * 已知限制：返回值硬编码源宿主的路由 `/web/environments/<envId>/fs/<path>?preview=true`，
 * 本包不定义该路由；不使用该约定的宿主必须传入 `buildPreviewUrl`。
 */
function defaultBuildPreviewUrl(envId: string, filePath: string): string {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  return `/web/environments/${envId}/fs/${encodedPath}?preview=true`;
}

/** 第三方默认兜底会直链下载预览源；这里只显示说明，下载保留在宿主工具栏。 */
function renderUnsupportedPreview({ viewport, options }: PreviewContext) {
  const message = document.createElement("p");
  message.className = "p-4 text-sm text-text-muted";
  message.textContent = options.messages.unsupportedTitle;
  viewport.append(message);
  return { destroy: () => message.remove() };
}

/**
 * 预览器内置文案的缺省取值。
 *
 * 键与包内其余文案同在 `fileTree.preview.*` 组下，真相来源只有一份（`uiComponents` 字典）；
 * 源实现把这份中文写死在组件里，于是宿主切成英文后预览器信息栏仍是中文。
 * 逐键取值而不是拼 key 前缀：字典是打平的 JSON，显式列出才能在缺键时被字面量扫描抓到。
 */
function buildDefaultPreviewMessages(t: TFunction): Partial<PreviewMessages> {
  return {
    loading: t("fileTree.preview.messages.loading"),
    unsupportedTitle: t("fileTree.preview.messages.unsupportedTitle"),
    downloadTitle: t("fileTree.preview.messages.downloadTitle"),
    downloadFile: t("fileTree.preview.messages.downloadFile"),
    file: t("fileTree.preview.messages.file"),
    unnamedFile: t("fileTree.preview.messages.unnamedFile"),
    format: t("fileTree.preview.messages.format"),
    unknown: t("fileTree.preview.messages.unknown"),
    mime: t("fileTree.preview.messages.mime"),
    undeclared: t("fileTree.preview.messages.undeclared"),
    size: t("fileTree.preview.messages.size"),
    source: t("fileTree.preview.messages.source"),
    remoteUrl: t("fileTree.preview.messages.remoteUrl"),
    localFile: t("fileTree.preview.messages.localFile"),
  };
}

/**
 * 错误边界：防止 FileViewer 内部异常导致父组件状态异常。
 *
 * 降级 UI 用统一的 `ErrorFallback`（§7.1）：它自带重试按钮（§7.2），点重试即清掉 `hasError`、重新挂载
 * `FileViewer`。主文案经 `fallbackText` 由调用方注入（类组件用不了 `useTranslation`，语言只在外面拿得到）：
 * 提示是渲染给用户看的，必须跟随当前语言，不能像源实现那样在边界内写死中文。
 *
 * **不回显错误正文**（§7.2）：原始错误只进 `componentDidCatch` 的 `console.error`。此前降级 UI 会把
 * `error.message` 渲染成第二行文本——它可能含第三方解析器的内部细节，且不随语言变化。
 */
class FileViewerErrorBoundary extends Component<{ children: ReactNode; fallbackText: string }, { hasError: boolean }> {
  constructor(props: { children: ReactNode; fallbackText: string }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[FileViewerPreview] 预览组件异常", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <ErrorFallback
          message={this.props.fallbackText}
          resetErrorBoundary={() => this.setState({ hasError: false })}
        />
      );
    }
    return this.props.children;
  }
}

/** 按工作区文件类型装配预览插件，并通过宿主注入的取数能力加载、取消及重试预览。 */
export function FileViewerPreview({
  envId,
  active = true,
  filePath,
  buildPreviewUrl = defaultBuildPreviewUrl,
  fetchPreview,
  onDownload,
  downloadPending = false,
  messages,
  locale,
  toolbarActions,
  fullscreenState,
  onQuoteSelection,
}: FileViewerPreviewProps) {
  const { t, i18n } = useTranslation(UI_COMPONENTS_NS);
  const quoteCallback = useRef(onQuoteSelection);
  quoteCallback.current = onQuoteSelection;
  const localFullscreen = usePageFullscreen(!fullscreenState);
  const { fullscreen, toggleFullscreen, fullscreenClassName } = fullscreenState ?? localFullscreen;
  // 缺省文案随语言重建（`t` 只在切语言时换身份），传入 `messages` 的宿主不受影响
  const previewMessages = useMemo(() => messages ?? buildDefaultPreviewMessages(t), [messages, t]);
  // locale 缺省跟随当前语言：第三方的日期/数字格式与内置词典都按它取，固定 zh-CN 会让英文界面出现中文格式
  const previewLocale: PreviewLocale = locale ?? (i18n.language?.startsWith("zh") ? "zh-CN" : "en-US");
  const previewUrl = useMemo(() => buildPreviewUrl(envId, filePath), [buildPreviewUrl, envId, filePath]);
  const fileName = useMemo(() => filePath.split("/").pop() ?? filePath, [filePath]);
  const mimeType = useMemo(() => getPreviewMimeType(filePath), [filePath]);
  const loadAsBlob = useMemo(() => shouldLoadPreviewAsBlob(filePath), [filePath]);
  // 文档类（markdown / LaTeX）在拿到字节后另走 `DocumentPreview`：markdown 复用本预览器渲染，
  // LaTeX 交给包内的结构渲染器。分类只算一次，分流与插件链共用同一份口径。
  const category = useMemo(() => classifyFile(filePath), [filePath]);
  const isDocument = isDocumentCategory(category);
  const [previewSource, setPreviewSource] = useState<string | Blob | null>(null);
  // 失败态只留结构（有状态码 / 无状态码），文案在渲染时按当前语言取：这里能拿到的错误要么是只带 `status`
  // 的 `PreviewSourceError`（`message` 是本地诊断串，不是服务端信封），要么是宿主域模块的异常，两类都没有
  // 可直接上屏的本地化正文。此前这里存的是 `error.message` 并原样上屏，界面因此会出现
  // 「文件预览加载失败 (500)」这类写死中文。
  const [loadError, setLoadError] = useState<{ status?: number } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const refresh = () => {
    onQuoteSelection?.(null);
    setReloadKey((key) => key + 1);
  };

  useEffect(() => {
    const separator = previewUrl.includes("?") ? "&" : "?";
    const requestUrl = reloadKey === 0 ? previewUrl : `${previewUrl}${separator}retry=${reloadKey}`;
    const controller = new AbortController();
    setPreviewSource(null);
    setLoadError(null);
    // iframe 和原生媒体只接收预览 URL，先读响应状态以免把错误响应交给播放器。
    const source = loadAsBlob
      ? loadByteAccuratePreviewSource(requestUrl, fetchPreview, { signal: controller.signal })
      : fetchPreview(requestUrl, { method: "HEAD", signal: controller.signal }).then((response) => {
          if (!response.ok) throw new PreviewSourceError(response.status);
          return requestUrl;
        });
    void source
      .then((source) => {
        if (!controller.signal.aborted) setPreviewSource(source);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        console.error("[FileViewerPreview] 预览源加载失败", error);
        setLoadError({ status: error instanceof PreviewSourceError ? error.status : undefined });
      });
    return () => controller.abort();
  }, [fetchPreview, loadAsBlob, previewUrl, reloadKey]);

  const plugins = useMemo(
    () =>
      [
        imagePlugin(),
        pdfPreviewPlugin(async () =>
          (await import("./pdf-runtime")).createPdfPlugin(t, () => quoteCallback.current?.(null)),
        ),
        officePlugin(),
        htmlPreviewPlugin(fetchPreview),
        // markdown 数学渲染：只匹配 markdown 扩展名，插在 textPlugin 之前接管它的渲染 + KaTeX 二次处理
        markdownMathPlugin(),
        textPlugin(),
      ].map(withWorkspaceFileExtension),
    [fetchPreview, t],
  );

  let content: ReactNode;
  if (loadError) {
    content = (
      <div className="flex-1 flex flex-col items-center justify-center p-4 gap-3" role="alert">
        {/* 文案取包内字典：状态码来自 PreviewSourceError（宿主域模块抛的其它错误只有通用文案，原始错误进 console） */}
        <span className="text-xs font-medium text-red-500">
          {loadError.status === 404
            ? t("fileTree.preview.fileMissing")
            : loadError.status === undefined
              ? t("fileTree.preview.loadFailedUnknown")
              : t("fileTree.preview.loadFailed", { status: loadError.status })}
        </span>
        <button type="button" className="text-xs text-primary hover:underline" onClick={refresh}>
          {t("fileTree.preview.retry")}
        </button>
      </div>
    );
  } else if (previewSource === null) {
    content = (
      <div className="flex-1 flex items-center justify-center p-4" role="status">
        <span className="text-xs text-text-muted">{t("fileTree.preview.loading")}</span>
      </div>
    );
  } else {
    const viewer = (
      <FileViewerErrorBoundary fallbackText={t("fileTree.preview.componentError")}>
        <SelectionContextMenu
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
          active={active}
          resetKey={reloadKey}
          onQuote={onQuoteSelection}
          readSelection={
            category === "pdf"
              ? (event) =>
                  readPdfTextSelection(event, (first, last) =>
                    first === last
                      ? t("fileTree.preview.pdf.page", { page: first })
                      : t("fileTree.preview.pdf.pages", { first, last }),
                  )
              : undefined
          }
        >
          <FileViewer
            file={previewSource}
            fileName={fileName}
            mimeType={mimeType}
            plugins={plugins}
            height="100%"
            fit="width"
            toolbar={false}
            fallback="custom"
            renderFallback={renderUnsupportedPreview}
            theme="auto"
            locale={previewLocale}
            messages={previewMessages}
          />
        </SelectionContextMenu>
      </FileViewerErrorBoundary>
    );

    // 文档类按 Blob 加载（`shouldLoadPreviewAsBlob`）：拿到字节后交给文档容器统一处理
    // 空文件 / 字节上限 / 源码回退；markdown 的渲染模式仍交给上面这个既有预览器。
    // 同样套错误边界：LaTeX 渲染层或按需 chunk 出错时降级范围止于预览面板，不牵连整个 artifacts 面板。
    content =
      isDocument && previewSource instanceof Blob ? (
        <FileViewerErrorBoundary fallbackText={t("fileTree.preview.componentError")}>
          <DocumentPreview
            kind={category}
            blob={previewSource}
            markdownView={viewer}
            active={active}
            onQuoteSelection={onQuoteSelection}
          />
        </FileViewerErrorBoundary>
      ) : (
        viewer
      );
  }

  return (
    <section
      aria-label={filePath}
      data-page-fullscreen={fullscreen}
      className={`flex h-full min-h-0 min-w-0 flex-col ${fullscreenClassName}`}
    >
      <div className="flex shrink-0 items-center justify-end gap-1 border-b border-border px-3 py-2">
        {toolbarActions}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("fileTree.refresh")}
          title={t("fileTree.refresh")}
          onClick={refresh}
        >
          <RefreshCw aria-hidden="true" className={previewSource === null ? "animate-spin" : undefined} />
        </Button>
        {onDownload && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("fileTree.preview.download")}
            title={t("fileTree.preview.download")}
            aria-busy={downloadPending}
            disabled={downloadPending}
            onClick={() => onDownload(filePath)}
          >
            {downloadPending ? <Spinner size="xs" /> : <Download aria-hidden="true" />}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t(fullscreen ? "fileTree.preview.exitFullscreen" : "fileTree.preview.fullscreen")}
          title={t(fullscreen ? "fileTree.preview.exitFullscreen" : "fileTree.preview.fullscreen")}
          onClick={toggleFullscreen}
        >
          {fullscreen ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{content}</div>
    </section>
  );
}
