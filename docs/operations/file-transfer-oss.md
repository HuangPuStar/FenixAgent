# Workspace 大文件中转 OSS

根开发 Compose 与 `docker/main/docker-compose.yml` 都恒启动主栈 `oss`（固定 `rustfs/rustfs:1.0.1`），不增加 feature 开关。启动链为 `oss` 健康 → `oss-init` 成功 → `rcs`；初始化还用签名 S3 请求确认对象层与 IAM 就绪。`./oss-data` 相对各自 Compose 解析，开发与生产各存一份。

此实例是平台共享对象存储的基础设施，后续可按 owner 分桶；首版仅创建 Machine 的私有临时桶 `fenix-transfers`。它与 Workflow、RAGFlow 自带的实例及数据完全独立。不要把这两栈的 bucket 或凭据接入本实例。

## 1. 配置

1. 用现有生成器更新模板：`bun run scripts/generate-env-example.ts`。生产按 `docker/main/.env.example` 填同目录 `.env`；根开发填仓库根 `.env`。不得提交真实凭据。
2. 独立生成管理员与应用的 access key / secret，例如分别执行 `openssl rand -hex 16` 与 `openssl rand -hex 32`。填入 `OSS_ROOT_ACCESS_KEY` / `OSS_ROOT_SECRET_KEY`、`RCS_S3_ACCESS_KEY_ID` / `RCS_S3_SECRET_ACCESS_KEY`。两种身份不得使用相同 access key；初始化要求 secret 至少 32 字符，凭据仅用字母、数字、`_`、`-`，不提供默认生产口令。
3. `RCS_S3_ENDPOINT` 接受无用户信息、path、query 或 fragment 的 HTTP/HTTPS origin，例如 `https://oss.example.com` 或内网 `http://oss.internal`；浏览器、主服务容器和每台执行机器必须均可解析并访问同一地址。HTTPS 的证书链需受信任。`http://oss:9000` 是初始化使用的 Docker 内部地址，通常不满足浏览器与远程机器可达要求。`RCS_S3_REGION` 在 Compose 缺省为 `us-east-1`，实例、初始化与签名统一使用此值。
4. `RCS_BASE_URL=https://console.example.com` 填控制台 origin。CORS 缺省使用此值；多个控制台来源通过 `OSS_CORS_ORIGINS` 填逗号分隔的精确 origin（无尾斜杠、路径或通配符）。Vite 开发可填 `http://localhost:3001,http://localhost:5173`。`RCS_FILE_TRANSFER_S3_BUCKET` 的模块默认值为 `fenix-transfers`；改名需同步入口 location。
5. Linux 首次手工启动前运行 `mkdir -p oss-data && sudo chown 10001:10001 oss-data`（生产先 `cd docker/main`）。`deploy.sh up/deploy` 会准备主栈与已启用组件的 RustFS 顶层数据目录；非 root 会给出 chown 提示，迁移过来的旧文件需人工核对递归属主。根开发 Compose 不经过该脚本，需自行准备。

纯源码运行可以完全不配置四项 `RCS_S3_*`，此时大文件中转禁用；四项中任一项已配置就必须全部配置，启动期拒绝部分配置。HTTP 支持内网域名、IP 和端口，不限 loopback。根 Compose 在未配置 OSS 时仍可解析，允许单独启动 postgres；生产 `ps` / `logs` / `down` 同样可用。`deploy.sh init/validate/up/deploy` 会报告或拒绝缺失的启动配置，OSS 自身的 `start-oss.sh` 也会在 RustFS 启动前拒绝空凭据或过短密钥，不会使用镜像内置口令。

管理员密钥只由 OSS 与一次性初始化 job 消费。`rcs` 的 env_file 与 Compose 插值共用 `.env`，因此编排显式将 `OSS_ROOT_*` 覆盖为空；应用实际只拿 `workspace/*` 的 `GetObject` / `PutObject` 权限。该应用 key 必须专用于文件中转，不复用已有组或其他业务身份。

## 2. HTTP/HTTPS 与入口限制

大小与超时只在启动时配置：主服务使用 `RCS_FILE_TRANSFER_MAX_SIZE_MB=1024`、`RCS_FILE_TRANSFER_TIMEOUT_SECONDS=600`；执行机器使用 `ACP_FILE_TRANSFER_MAX_SIZE_MB=1024`、`ACP_FILE_TRANSFER_TIMEOUT_SECONDS=600`。大小单位为 MiB，超时单位为秒。调小业务值只需改 RCS；提高执行硬限制时同步改 ACP 并重启，首次支持 S3 仍须升级旧执行端一次。浏览器 PUT、RCS 搬运及 ACP 执行分别计时，不是一次上传合计 10 分钟；下载只限制准备阶段，原生下载由浏览器管理。

前端统一通过认证的 `GET /web/environments/:id/file-transfer-policy` 读取当前值。控制请求等待为 RCS 超时加 60 秒，签名有效期为 RCS 超时加 300 秒。修改环境变量后重启对应服务；调大时须同步下面 Nginx 的大小/超时和前置代理额度。首版不做分片，实际单次 PUT 大小还受 OSS 服务限制；RCS 时限最多 86400 秒，与临时桶一天保留期配合。

随主栈交付的 [`docker/main/file-transfer-nginx.conf`](../../docker/main/file-transfer-nginx.conf) 可装入宿主 nginx 的 `http` 配置。替换 OSS / 控制台域名与证书路径；已有控制台 nginx 时把对应控制请求 location 合入原 server。先运行 `nginx -t`，通过后 reload。

内网使用 HTTP 时，将对应 server 的 `listen 443 ssl` 改为 `listen 80`（或指定内网端口），移除该 server 的 `ssl_certificate` / `ssl_certificate_key`，其余代理方法、路径、大小和超时限制保留。`RCS_S3_ENDPOINT` 填这个浏览器可达的 HTTP 入口；Compose 的 RustFS 回环绑定不变。HTTP 控制台可直接使用 HTTP 存储；HTTPS 控制台访问 HTTP 存储还受浏览器的[混合内容](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content)与[本地网络访问权限](https://developer.chrome.com/blog/local-network-access)规则约束，应按实际浏览器验收。

1. OSS 只绑定宿主 `127.0.0.1:19000`（可用 `OSS_HTTP_PORT` 改端口，并同步 nginx upstream）。9001 管理控制台关闭；公开入口仅代理 `/fenix-transfers/workspace/`，保留原 Host、path 与 query，避免破坏 SigV4。其他桶与管理 API 返回 404。
2. 传输桶 location 设置 `client_max_body_size 1g`，恰好 1GiB 的 PUT 可进入，超过 1GiB 返回 413；流式代理关闭 request buffering，防止代理先把整个文件落盘。主控制台保留 108MiB 普通请求预算。
3. `/web/environments/:id/file-uploads/:uploadId/complete` 与 `/file-downloads` 的代理读/写超时为 660 秒，覆盖 600 秒搬运上限；其他控制台请求保留原超时。CDN、负载均衡、WAF 若在 nginx 前方，也必须满足相同请求上限与 11 分钟等待，不能只修改 nginx。
4. OSS 的访问日志关闭、错误日志丢弃，避免记录签名 query。其他入口不得记录 presigned URL。内部 S3 管理请求不经过公开入口。

## 3. 初始化与验收

`oss-init` 通过镜像自带 curl SigV4 API 幂等创建专用桶。新桶写入管理 tag `fenix-purpose=workspace-file-transfers-v1`；已有桶必须先读到相同 tag，才允许继续删除匿名策略、设私有 ACL、配置精确 CORS 和整桶 1 天过期规则，然后创建/更新专用 IAM 应用账号及前缀策略。已有桶无 tag 或 tag 不匹配时立即失败，不修改对象、ACL、policy、CORS、tag 或生命周期；管理员可读桶本身不构成接管依据。重跑不删除桶或对象，也不处理其他业务桶。初始化失败即阻止 RCS 启动，日志只给阶段与 HTTP 状态，不回显响应正文或密钥。

```bash
docker compose -f docker/main/docker-compose.yml ps -a oss oss-init rcs
docker compose -f docker/main/docker-compose.yml logs oss-init
# 配置调整后重跑（不会清空对象）
docker compose -f docker/main/docker-compose.yml up -d --force-recreate oss-init rcs
```

1. `oss` 必须 healthy、`oss-init` 必须 `Exited (0)`；初始化完成行出现后再验收 RCS。
2. 从浏览器验证实际 Origin 的 PUT 预检与签名 PUT；从主服务和真实机器验证签名 GET、条件读取、中文下载名、500MiB SHA-256 一致、恰好 1GiB 成功和 1GiB+1 被入口/执行端拒绝。
3. 验证匿名读为 403，应用账号不能 DELETE 对象、建桶、列桶、调用 admin、写 `workspace/` 外或其他桶；重复初始化后原对象仍可读。对象回收由生命周期处理；测试对象清理由管理员执行。
4. 读取生命周期确认 `Enabled`、空 Prefix、`Days=1`；再跨日确认对象确实被固定 RustFS 版本清理。配置读回成功不等于过期扫描已执行，不能据此宣称跨日验收通过。
5. 本地可运行 `RUN_OSS_INTEGRATION=1 bun test scripts/__tests__/oss-init.integration.test.ts`，测试创建独立容器和临时数据目录，验证初始化副作用并自动清理；不会启动 main 或现网服务。

## 4. 运维与回滚

发布顺序：OSS 与初始化、HTTP/HTTPS 入口 → 支持 `s3Transfer` 的执行机器 → 主服务与前端。应用回滚时关闭大文件入口，保留 OSS、桶和 `./oss-data`；已落盘的 workspace 文件不逆向删除，临时对象继续按生命周期清理，无数据库迁移。

`./oss-data` 包含对象及 IAM 状态，独立于 RCS 挂载的 `./data`，不得挂载给 RCS 或其他应用。临时桶可接受 1 天后回收，但不要单独清空整个共享实例。`down --purge-data --yes` 会删除主栈 data 和独立 oss-data 目录。备份/搬迁须保留 oss-data，连同 `.env` 的密钥材料单独保管；恢复后先核对 uid/gid 10001，再重跑初始化和权限验收。凭据轮换按下一节区分同 ID 换密钥与更换身份，重跑初始化不会自动撤销未选中的旧 IAM 用户。

## 5. 桶归属与凭据轮换

1. 已有无标记桶不会自动接管。先核对其业务归属、对象、匿名 policy、ACL 和生命周期；首版应直接使用新建的专用 `fenix-transfers` 桶。若旧版本曾建过专用临时桶，只有部署方确认整桶均可一天回收后，才可通过管理员 S3 PutBucketTagging 显式写入 `fenix-purpose=workspace-file-transfers-v1` 并重跑。不要为绕过错误给不确定归属的业务桶补 tag。
2. **保持同一个 access ID，仅更换 secret**：更新 `RCS_S3_SECRET_ACCESS_KEY` 并重跑初始化/主服务，用新密钥验证 HEAD/GET/PUT；再用仍未过期的旧签名 URL 或旧密钥请求同一已存在测试对象，确认返回 403。旧签名应重新申请，不能仅以新密钥成功判断轮换完成。
3. **改成新的 access ID**：初始化会创建新 IAM 用户并关联传输策略，旧用户及其长期密钥仍可能有效；改 env 和重跑不代表旧凭据失效。记录并核实旧 ID 的专用归属，先用新身份完成读写与客户端切换，再由管理员从内部 OSS 入口显式禁用旧用户。不要自动删除不确定归属的身份。
4. 管理操作走宿主回环 `http://127.0.0.1:19000`（修改过 `OSS_HTTP_PORT` 时对应调整），以管理员 SigV4 凭据调用：先 `GET /rustfs/admin/v3/user-info?accessKey=<旧ID>` 核对身份与策略，再 `PUT /rustfs/admin/v3/set-user-status?accessKey=<旧ID>&status=disabled`（成功为 200）。管理员凭据用权限 0600 的 curl config/受控密钥来源，不填入命令历史、不打印响应中的密钥；公开 S3 入口不发布 admin API。
5. 禁用后验证旧密钥和未过期旧签名对同一已存在对象返回 403，新身份仍可 HEAD/GET/PUT。待所有旧客户端停止且确认无需回退，再显式 `DELETE /rustfs/admin/v3/remove-user?accessKey=<旧ID>` 撤销旧用户（成功为 200），并重复新旧身份验证。撤销动作只针对已核实的专用旧身份，初始化脚本不替运维方推断归属。
