import { beforeEach, expect, mock, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, createElement, type DragEvent, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { type ComposerFileInfo, uploadComposerFiles } from "../chat/composer/composer-file-processing";
import { useDragUpload } from "../chat/composer/useDragUpload";
import en from "../i18n/locales/en/uiComponents.json";
import { UI_COMPONENTS_NS } from "../i18n/namespace";

/**
 * 拖拽上传（`web/chat/composer/useDragUpload`）的行为测试。
 *
 * 来源：`packages/agent-runtime/web/__tests__/drag-upload.test.ts` 迁移。
 * 纯化差异：源实现直连宿主 `uploadChatFiles(envId, files)`，测试靠 mock `globalThis.fetch`
 * 同时验证请求 URL 与 FormData；包内上传改为注入端口（`uploadFiles`），请求 URL / FormData 由
 * 宿主装配决定（其覆盖见 `apps/web/src/__tests__/fs-upload-url.test.ts` 的
 * 「always uploads to the user file area」），包内只对「拖拽文件交给注入的上传回调」
 * 「服务端返回的路径原样进入 onUploaded」「超限文件不上传」负责。
 */

// 设置最小 DOM 环境（React 19 需要 window + document）
const win = initializeHappyDomWindow(new Window());
const i18n = createInstance();
await i18n.init({
  lng: "en",
  initAsync: false,
  defaultNS: UI_COMPONENTS_NS,
  resources: { en: { [UI_COMPONENTS_NS]: en } },
});
const g = globalThis as Record<string, unknown>;
g.window = win;
g.document = win.document;
g.navigator = win.navigator;
g.HTMLElement = win.HTMLElement;
g.customElements = win.customElements;
// React 19 的 act 环境标记，缺失时 act 不批处理更新
g.IS_REACT_ACT_ENVIRONMENT = true;

// 简易 renderHook（项目无 @testing-library/react，用 react-dom/client 手写）
function renderHook<T>(hookFn: () => T): {
  result: { current: T };
  unmount: () => void;
} {
  const result: { current: T } = {} as never;
  let root: Root | null = null;
  const container = win.document.createElement("div");

  function Comp() {
    result.current = hookFn();
    return null as unknown as ReactNode;
  }

  root = createRoot(container as unknown as HTMLElement);
  act(() => {
    root!.render(createElement(I18nextProvider, { i18n }, createElement(Comp)));
  });

  return {
    result,
    unmount: () =>
      act(() => {
        root!.unmount();
        root = null;
      }),
  };
}

// 记录注入的上传端口收到的文件，供断言拖拽链路是否发起上传
const uploadCalls: File[][] = [];

beforeEach(() => {
  uploadCalls.length = 0;
});

// 构造最小可用的拖拽事件（仅提供 handleDrop 依赖的 dataTransfer.files）
function dropEvent(files: File[]): DragEvent {
  return {
    preventDefault: () => {},
    dataTransfer: { files },
  } as unknown as DragEvent;
}

// 拖拽上传走注入的 uploadChatFiles 端口：把拖入的文件原样交给宿主上传实现，
// 由宿主 POST 到 workspace 的 user/ 目录（包内不再持有请求细节）。
// Chat 用户上传与文件选择器保持一致，避免文件落入 Agent 工作区根目录。
test("拖拽上传把文件交给注入的上传端口", async () => {
  const onUploaded = mock((_file: ComposerFileInfo) => {});
  const uploadFiles = async (files: File[]) => {
    uploadCalls.push(files);
    return [];
  };
  const { result, unmount } = renderHook(() => useDragUpload({ uploadFiles, onUploaded, onError: mock(() => {}) }));
  const file = new File(["content"], "report.txt");

  await act(async () => {
    await result.current.handleDrop(dropEvent([file]));
  });

  expect(uploadCalls.length).toBe(1);
  // File 经闭包传递后仍保持引用身份，按对象相等断言拖入的原始文件未被替换
  expect(uploadCalls[0]?.[0]).toBe(file);
  unmount();
});

// 上传成功后回填 user/ 下的 workspace 相对路径，供聊天引用和文件预览复用。
test("上传成功后 onUploaded 携带 user/ 下的 workspace 相对路径", async () => {
  const onUploaded = mock((_file: ComposerFileInfo) => {});
  // 服务端返回 workspace 相对路径（Chat 上传固定写入 user/ 目录）
  const uploadFiles = async () => [{ name: "report.txt", path: "user/report.txt" }];
  const { result, unmount } = renderHook(() => useDragUpload({ uploadFiles, onUploaded, onError: mock(() => {}) }));
  const file = new File(["content"], "report.txt");

  await act(async () => {
    await result.current.handleDrop(dropEvent([file]));
  });

  expect(onUploaded).toHaveBeenCalledTimes(1);
  const info = onUploaded.mock.calls[0][0];
  expect(info.name).toBe("report.txt");
  expect(info.path).toBe("user/report.txt");
  expect(info.type).toBe("file");
  unmount();
});

// 额度由统一上传端口决定，组件沿用现有的错误反馈。
test("上传端口拒绝超限文件后触发 onError", async () => {
  const onError = mock(() => {});
  const uploadFiles = async (files: File[]) => {
    uploadCalls.push(files);
    throw Object.assign(new Error(""), { code: "payload_too_large" });
  };
  const { result, unmount } = renderHook(() => useDragUpload({ uploadFiles, onUploaded: mock(() => {}), onError }));
  const bigFile = { size: 1024 * 1024 * 1024 + 1, name: "big.bin" } as unknown as File;

  await act(async () => {
    await result.current.handleDrop(dropEvent([bigFile]));
  });

  expect(onError).toHaveBeenCalledTimes(1);
  expect(uploadCalls.length).toBe(1);
  unmount();
});

// 普通附件拖拽与文件选择共享 1GiB 上限，不再误拒绝超过 100MiB 的文件。
test("拖拽接受 1GiB 普通附件", async () => {
  const uploaded: string[] = [];
  const { result, unmount } = renderHook(() =>
    useDragUpload({
      uploadFiles: async (files) => files.map((file) => ({ name: file.name, path: `user/${file.name}` })),
      onUploaded: (file) => uploaded.push(file.path),
    }),
  );
  await act(async () => {
    await result.current.handleDrop(dropEvent([{ name: "big.bin", size: 1024 * 1024 * 1024 } as File]));
  });
  expect(uploaded).toEqual(["user/big.bin"]);
  unmount();
});

// 宿主附件端口会把冲突转换为 i18n key，拖拽提示仍须展示译文。
test("拖拽上传翻译宿主端口的改名反馈", async () => {
  const errors: string[] = [];
  const { result, unmount } = renderHook(() =>
    useDragUpload({
      uploadFiles: (files) =>
        uploadComposerFiles(files, async () => {
          throw Object.assign(new Error("exists"), { code: "path_conflict" });
        }),
      onUploaded: () => {},
      onError: (message) => errors.push(message),
    }),
  );
  await act(async () => {
    await result.current.handleDrop(dropEvent([new File(["x"], "same.txt")]));
  });
  expect(errors).toEqual(["The file cannot be overwritten. Rename it and try again."]);
  unmount();
});
