import Elysia from "elysia";
import {
  FileTransferCompleteHeadersSchema,
  FileTransferCompleteParamsSchema,
  FileTransferCompleteRequestSchema,
  FileTransferCompleteResponseSchema,
  FileTransferDownloadRequestSchema,
  FileTransferDownloadResponseSchema,
  FileTransferErrorResponseSchema,
  FileTransferParamsSchema,
  FileTransferPolicyResponseSchema,
  FileTransferUploadRequestSchema,
  FileTransferUploadResponseSchema,
} from "../../../schemas/file-transfer.schema";
import type { MachineFileActor } from "../../facades/machine-file-facade";
import { machineFileTransferFacade } from "../../facades/machine-file-transfer-facade";
import { toFileError, writeOptionsFrom } from "../../http/file-route-helpers";
import type { WebMachineRouteDependencies } from "../dependencies";

function actor(store: unknown): MachineFileActor {
  const state = store as { authContext?: MachineFileActor };
  if (!state.authContext) throw new Error("File transfer authentication context is missing");
  return state.authContext;
}
/** 对签名 URL 和失败信息一律禁用缓存。 */
async function respond(run: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json({ success: true, data: await run() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const fileError = toFileError(error);
    if (!fileError) throw error;
    return Response.json(fileError.body, {
      status: fileError.status,
      headers: {
        "Cache-Control": "no-store",
        ...(fileError.retryAfter ? { "Retry-After": fileError.retryAfter } : {}),
      },
    });
  }
}
const errors = {
  400: FileTransferErrorResponseSchema,
  403: FileTransferErrorResponseSchema,
  404: FileTransferErrorResponseSchema,
  409: FileTransferErrorResponseSchema,
  413: FileTransferErrorResponseSchema,
  422: FileTransferErrorResponseSchema,
  429: FileTransferErrorResponseSchema,
  503: FileTransferErrorResponseSchema,
};
/** 认证策略与传输控制接口；文件正文只走浏览器/执行端与 S3。 */
export function createWebFileTransferRoutes(deps: WebMachineRouteDependencies) {
  return new Elysia({ name: "web-file-transfer", prefix: "/environments" })
    .use(deps.authGuardPlugin)
    .onRequest(({ set }) => {
      set.headers["Cache-Control"] = "no-store";
    })
    .get(
      "/:id/file-transfer-policy",
      ({ store, params }) => respond(() => machineFileTransferFacade.policy(actor(store), params.id)),
      {
        sessionAuth: true,
        params: FileTransferParamsSchema,
        response: { 200: FileTransferPolicyResponseSchema, ...errors },
        detail: {
          tags: ["FS"],
          summary: "读取文件传输策略",
          description: "校验环境权限后返回单文件业务上限和大文件每段传输超时，不依赖 S3 是否启用。",
        },
      },
    )
    .post(
      "/:id/file-uploads",
      ({ store, params, body }) =>
        respond(() => machineFileTransferFacade.initializeUpload(actor(store), params.id, body.size)),
      {
        sessionAuth: true,
        params: FileTransferParamsSchema,
        body: FileTransferUploadRequestSchema,
        response: { 200: FileTransferUploadResponseSchema, ...errors },
        detail: {
          tags: ["FS"],
          summary: "初始化大文件上传",
          description: "校验权限、业务限额、存储和执行能力后签发临时 PUT URL，支持超过 20MiB 的文件。",
        },
      },
    )
    .post(
      "/:id/file-uploads/:uploadId/complete",
      ({ store, params, body, request, server, headers }) => {
        // 仅搬运控制请求关闭 Bun 空闲超时，业务仍受本段传输超时约束。
        server?.timeout(request, 0);
        return respond(() =>
          machineFileTransferFacade.completeUpload(
            actor(store),
            params.id,
            params.uploadId,
            body,
            request.signal,
            writeOptionsFrom(headers)?.opId,
          ),
        );
      },
      {
        sessionAuth: true,
        params: FileTransferCompleteParamsSchema,
        headers: FileTransferCompleteHeadersSchema,
        body: FileTransferCompleteRequestSchema,
        response: { 200: FileTransferCompleteResponseSchema, ...errors },
        detail: {
          tags: ["FS"],
          summary: "完成大文件上传",
          description: "重新授权、HEAD 校验对象并条件读取后原子新建工作区文件；同名返回 409。",
        },
      },
    )
    .post(
      "/:id/file-downloads",
      ({ store, params, body, request, server }) => {
        server?.timeout(request, 0);
        return respond(() =>
          machineFileTransferFacade.prepareDownload(actor(store), params.id, body.path, request.signal),
        );
      },
      {
        sessionAuth: true,
        params: FileTransferParamsSchema,
        body: FileTransferDownloadRequestSchema,
        response: { 200: FileTransferDownloadResponseSchema, ...errors },
        detail: {
          tags: ["FS"],
          summary: "准备大文件下载",
          description: "执行端流式导出并 HEAD 复核后返回带附件名称的短期 GET URL。",
        },
      },
    );
}
