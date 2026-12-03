#!/usr/bin/env bash
#
# FenixAgent 环境启动入口（docker/deploy.sh）
# 权威文档：docs/operations/docker-topology.md（§9）
#
# 用法（可在仓库任意位置执行，脚本自定位）：
#   ./docker/deploy.sh init                初始化配置：把各 .env.example 落成 .env（已存在则跳过）、生成缺失的部署期键，并报告还缺哪些必填项
#   ./docker/deploy.sh validate            只校验必填项（与 up / deploy 启动前的检查同一套）
#   ./docker/deploy.sh up                  启动整个环境：主服务 + 基础服务 + deploy.env 中启用的依赖
#   ./docker/deploy.sh deploy              发布：拉镜像 → DDL 迁移 → 数据迁移 → 启动
#   ./docker/deploy.sh down [--purge-data --yes]  先停应用并排空，再停普通依赖，最后停观测依赖并清理网络
#   ./docker/deploy.sh ps                  查看主服务与已启用依赖的状态
#   ./docker/deploy.sh logs <rcs|目录名> [--follow]
#   ./docker/deploy.sh config              干跑：只打印将执行的命令，不启动任何容器
#   ./docker/deploy.sh export <目标目录>    导出交付面：把受版本控制的 docker/ 拷到该目录下（不含 .env 与 data，已存在文件一律不覆盖）
#   （交付面守卫：在 git 工作区内只放行 export；init / validate / up / deploy / config 被拒，down / ps / logs 只告警）
#   ./docker/deploy.sh --config <路径> <命令>
#
# 配置：默认读同目录的 deploy.env（首次使用：./docker/deploy.sh init）；同目录只有一份别的 *.env 时用它，
#       有多份则用 --config 指定。主服务的应用配置与密钥读 docker/main/.env——与它的编排同目录，compose
#       自己也读这一份（同一份文件，不两处维护）；脚本还把它导出给依赖编排，供两侧共用的键（如
#       LITELLM_MASTER_KEY 与主服务的 RCS_MODEL_GATEWAY_ADMIN_KEY）取到同一个值。
#       WORKFLOW_V2_PLATFORM_ACCOUNT_EMAIL 不在 compose 的 ${VAR:?} 扫描面上：本脚本在
#       init / up / deploy 时按主机名生成并固化它（validate 与 config 干跑只读；见 docker-topology.md §9）。
# 镜像：第三方镜像固定版本、写在各 compose 文件里；主服务 rcs 的 tag 由 docker/main/.env 的
#       RCS_IMAGE_TAG 显式提供（CI 产出的 sha-<commit>），up / deploy 前校验必填，脚本不推导版本。
#
# 主服务编排固定为 docker/main/docker-compose.yml（生产形态：不声明 build、只用发布镜像）。
# 仓库根 docker-compose.yml 是 dev 形态（带 build，本地构建）——不归本脚本管；两者同项目名
# `fenix`、同网络 `fenix-server`，二选一运行。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# 主服务编排（生产形态）：docker/main/docker-compose.yml。它不声明 build，镜像必须先 pull；
# 根 docker-compose.yml 是 dev 形态（带 build），由开发者直接 `docker compose up -d --build` 使用。
TOP_COMPOSE="$SCRIPT_DIR/main/docker-compose.yml"
# 主服务的 env 文件：与主服务编排同目录（compose 的项目目录就是那里，插值与 env_file 都读这一份）。
# 仓库根 .env 只服务 dev 形态（根编排与 `bun run dev`），不是本脚本的配置来源。
MAIN_ENV_FILE="$SCRIPT_DIR/main/.env"
CONFIG_FILE="$SCRIPT_DIR/deploy.env"
# --config 显式指定过配置文件吗？显式指定时不再做同目录自动发现（见 resolve_config_file）
CONFIG_EXPLICIT=""

DRY_RUN=0

# 主服务编排里以 profile 门控的可选服务：名字是 compose 的 profile 名，不对应 docker/ 下的目录
# （见 docker/main/docker-compose.yml）。这套名字必须与 scripts/lib/env-example-spec.ts 的
# MAIN_FEATURE_SWITCHES 一致（生成器测试逐项比对）
MAIN_OPTIONAL_FEATURES="REDIS"
# 观测依赖的停止顺序，按数据流反向：应用 → Collector → OO。必须显式写死：
# discover_deps 的目录遍历按字典序，openobserve 会排在 otel-collector 之前，先停 OO 会让 Collector 的队列无处可送。
OBSERVABILITY_DRAIN_DEP="otel-collector"
OBSERVABILITY_STOP_ORDER="$OBSERVABILITY_DRAIN_DEP openobserve"
# 启动顺序与停止顺序相反：先 OO（Collector 的出口）再 Collector，最后才起 rcs，首批遥测就有接收端。
OBSERVABILITY_START_ORDER="openobserve $OBSERVABILITY_DRAIN_DEP"
# 不参与依赖发现的目录（与 scripts/generate-env-example.ts 的 DEPLOY_EXCLUDED_DIRS 同一规则）：
# main 是主服务编排本身（compose_top 直接操作，不是依赖单元）。
EXCLUDED_DIRS="main"

# 交付面（export）排除的目录：dev/ 只服务仓库内的 dev 形态（它的变量由仓库根编排 include），
# compose-explorer/ 是读仓库根的本地只读工具——两者都不随交付面外发。
EXPORT_EXCLUDED_DIRS="dev compose-explorer"

log() { printf '[deploy] %s\n' "$*"; }
warn() { printf '[deploy] 警告：%s\n' "$*" >&2; }
die() {
    printf '[deploy] 错误：%s\n' "$*" >&2
    exit 1
}

usage() {
    sed -n '3,23p' "$0" | sed 's/^# \{0,1\}//'
}

# 统一执行入口：config 干跑时只打印命令，便于审计与排障。
run() {
    if [[ "$DRY_RUN" == "1" ]]; then
        printf '+ %s\n' "$*"
    else
        "$@"
    fi
}

# 语义化版本比较：version_ge 1.2.3 1.2.0 → true
version_ge() {
    [[ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n1)" == "$2" ]]
}

# 解析 KEY=VALUE 配置并导出为环境变量。
# 为什么不用 source：.env 的值是字面量，source 会展开 $、反引号等字符，密钥可能被意外改写（文档 §8）。
# 仅支持 KEY=VALUE（值可带成对引号、可含 #），这是 deploy.env 与主服务 env 的统一格式约定。
load_env_file() {
    local file="$1" line key value
    [[ -f "$file" ]] || return 0
    while IFS= read -r line || [[ -n "$line" ]]; do
        line="${line%$'\r'}"
        [[ -z "${line//[[:space:]]/}" ]] && continue
        [[ "$line" =~ ^[[:space:]]*# ]] && continue
        [[ "$line" == *"="* ]] || continue
        key="${line%%=*}"
        value="${line#*=}"
        key="$(printf '%s' "$key" | tr -d '[:space:]')"
        [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
        case "$value" in
            \"*\") value="${value#\"}" && value="${value%\"}" ;;
            \'*\') value="${value#\'}" && value="${value%\'}" ;;
        esac
        printf -v "$key" '%s' "$value"
        export "$key"
    done <"$file"
}

# 目录名 → 开关变量名：sandbox-peri → FENIX_FEATURE_SANDBOX_PERI
feature_var() {
    printf 'FENIX_FEATURE_%s' "$(printf '%s' "$1" | tr '[:lower:]-' '[:upper:]_')"
}

# 观测依赖必须最后停，且内部顺序由 OBSERVABILITY_STOP_ORDER 固定。两套 Compose 保持独立，不引入 depends_on。
is_observability_dep() {
    case " $OBSERVABILITY_STOP_ORDER " in
        *" $1 "*) return 0 ;;
        *) return 1 ;;
    esac
}

# 应用容器 stop 后仍保留（到最终 down 才删除）：用退出码区分有界关闭与超时强杀。
# 137 = 宽限期结束后的 SIGKILL，说明最后日志/Span 可能没来得及 flush；只告警，不能让 down 失败。
warn_if_rcs_stop_unclean() {
    local container_id="$1" code
    [[ -n "$container_id" ]] || return 0
    code="$(docker inspect -f '{{.State.ExitCode}}' "$container_id" 2>/dev/null || true)"
    case "$code" in
        0 | "") ;;
        137) warn "rcs 在 stop_grace_period 内未退出（137/SIGKILL）：退出日志与最后一批 Span 可能丢失，检查关闭耗时与 OTEL endpoint" ;;
        *) warn "rcs 退出码 ${code}：关闭阶段存在失败，检查 rcs 日志中的「停止接收请求失败/宿主清理失败/遥测刷新失败」" ;;
    esac
}

# 扫描依赖目录：docker/*/docker-compose.yml（排除 EXCLUDED_DIRS）；新增依赖零脚本改动。
discover_deps() {
    local dir name skip
    for dir in "$SCRIPT_DIR"/*/; do
        name="$(basename "$dir")"
        [[ -f "$dir/docker-compose.yml" ]] || continue
        for skip in $EXCLUDED_DIRS; do
            [[ "$name" == "$skip" ]] && continue 2
        done
        printf '%s\n' "$name"
    done
}

# 开关是否打开：仅显式 true 视为打开，未声明一律关闭。
feature_enabled() {
    local var
    var="$(feature_var "$1")"
    [[ "${!var:-false}" == "true" ]]
}

# 未知开关是错误：防止拼写错误导致依赖静默不启动（文档 §7 规则）。
validate_config() {
    local var name reserved dir
    while IFS= read -r var; do
        name="${var#FENIX_FEATURE_}"
        for reserved in $MAIN_OPTIONAL_FEATURES; do
            [[ "$name" == "$reserved" ]] && continue 2
        done
        dir="$(printf '%s' "$name" | tr '[:upper:]_' '[:lower:]-')"
        [[ -f "$SCRIPT_DIR/$dir/docker-compose.yml" ]] ||
            die "deploy.env 中的 $var 没有对应依赖目录（docker/$dir/ 不存在）：请修正拼写或删除该开关"
    done < <(compgen -v | grep '^FENIX_FEATURE_' | sort)
}

# 配置初始化与必填项校验（init / validate / up / deploy 共用）：实现在 docker/lib/config.sh。
CONFIG_LIB="$SCRIPT_DIR/lib/config.sh"
[[ -f "$CONFIG_LIB" ]] || die "缺少 ${CONFIG_LIB#"$REPO_ROOT"/}：deploy.sh 的配套库，交付时需完整带 docker/ 目录"
# shellcheck source=lib/config.sh
. "$CONFIG_LIB"

cmd_init() {
    local name existing
    log "初始化配置：把各 .env.example 落成 .env（已存在的一律跳过）"
    if [[ -f "$CONFIG_FILE" ]]; then
        log "跳过（已存在，不覆盖）：docker/deploy.env"
    else
        # 同目录已有自定义名的配置文件时**不**生成规范名：否则 init 之后的 up 会从那份改成这份，
        # 悄悄换了配置来源（比如开关全关的模板 vs 部署方写好的 prod.env）。
        existing="$(list_dir_env_files)"
        if [[ -n "$existing" ]]; then
            while IFS= read -r line; do
                [[ -n "$line" ]] &&
                    log "跳过：同目录已有配置文件 ${line#"$REPO_ROOT"/}（脚本默认用它，不再生成规范名 deploy.env）"
            done <<<"$existing"
        else
            materialize_env_file "$SCRIPT_DIR/deploy.env.example" "$CONFIG_FILE"
        fi
    fi
    materialize_env_file "$SCRIPT_DIR/main/.env.example" "$MAIN_ENV_FILE"
    for name in $(discover_deps); do
        materialize_env_file "$SCRIPT_DIR/$name/.env.example" "$SCRIPT_DIR/$name/.env"
    done
    # 部署期身份键在这里就要有值：它不在下面的必填项扫描面上，缺失只会在 rcs 启动时报错（topology §9）。
    ensure_workflow_platform_account_email

    log "初始化完成，检查必填项："
    resolve_config_file || true
    load_config
    validate_config
    if validate_required_env; then
        log "可以直接启动：./docker/deploy.sh up"
    else
        log "按上面的路径补齐必填项后重跑 ./docker/deploy.sh validate（up / deploy 也会在启动前再校验一次）"
    fi
}

cmd_validate() {
    validate_required_env || die "必填项校验未通过：见上面的清单"
}

# 交付面清单：受版本控制的 docker/ 文件（`git ls-files`）。本机配置（各 .env、deploy.env）、数据目录
# （data/、main/workflow 等）与运行期产物都在 .gitignore 里，因此天然不进交付面——交付面是编排的快照，
# 不是本机状态的副本。
export_file_list() {
    local file prefix skip
    while IFS= read -r file; do
        skip=0
        for prefix in $EXPORT_EXCLUDED_DIRS; do
            if [[ "$file" == "docker/$prefix/"* ]]; then
                skip=1
                break
            fi
        done
        [[ "$skip" == "1" ]] || printf '%s\n' "$file"
    done < <(git -C "$REPO_ROOT" ls-files -- docker)
}

# 导出交付面：生产部署不在仓库工作区里跑——编排与脚本都受版本控制，下一次 `git pull` 会就地改写它们，
# 而配置面与数据还停在旧结构上，容器重建时故障现场很难归因。交付面拷到仓库外，由那份副本启动。
cmd_export() {
    local target="${1:-}" file dest copied=0 same=0 skipped=0 dirty drifted="" deleted
    [[ -n "$target" && "$target" != -* ]] ||
        die "用法：./docker/deploy.sh export <目标目录>（把受版本控制的 docker/ 拷到该目录下）"
    git -C "$REPO_ROOT" rev-parse --git-dir >/dev/null 2>&1 ||
        die "导出交付面需要 git：清单取自版本控制，而 $REPO_ROOT 不是 git 工作区"
    # 区别「工作区里有意的未提交删除」与「文件缺失」：只有前者可以跳过，后者说明工作区不完整。
    deleted="$(git -C "$REPO_ROOT" ls-files --deleted -- docker)"

    # 先规范化路径再判是否落在仓库内：顺序不能反，否则「拒绝导出」会先在仓库里留下一个空目录。
    # 目标目录自身可能还不存在，因此靠它已存在的父目录解析（尾斜杠先归一，basename 才取对）。
    target="${target%/}"
    local parent
    parent="$(dirname "$target")"
    [[ -d "$parent" ]] || mkdir -p "$parent" || die "无法创建目标目录的父目录：$parent"
    target="$(cd "$parent" && pwd)/$(basename "$target")"
    # 变量一律写 `${var}` 花括号形式：紧跟全角标点时（如 `（${target}）`），bash 3.2 会把多字节字符
    # 当成变量名的一部分，`set -u` 下直接报 unbound variable（macOS 自带的就是 3.2）。
    case "$target/" in
        "$REPO_ROOT"/*) die "目标目录不能落在仓库内（${target}）：交付面必须与工作区隔离，否则拉取代码一样会牵着生产跑" ;;
    esac
    [[ -d "$target" ]] || mkdir -p "$target"

    dirty="$(git -C "$REPO_ROOT" status --porcelain -- docker)"
    [[ -z "$dirty" ]] || warn "docker/ 下有未提交改动：导出的是当前工作区内容，与来源 commit 不一致"

    while IFS= read -r file; do
        dest="$target/$file"
        # 未提交删除仍会出现在 git ls-files；导出的是当前工作区，跳过它并计入 skipped。
        if [[ ! -e "$REPO_ROOT/$file" && ! -L "$REPO_ROOT/$file" ]]; then
            if grep -Fxq "$file" <<<"$deleted"; then
                skipped=$((skipped + 1))
                continue
            fi
            # 不是未提交删除却读不到文件：继续下去会产出缺文件的交付面，必须在导出时暴露。
            die "受版本控制的文件在工作区缺失：${file}（git 未标记为删除，交付面会不完整；请恢复文件或检查工作区）"
        fi
        mkdir -p "$(dirname "$dest")"
        if [[ ! -e "$dest" ]]; then
            cp "$REPO_ROOT/$file" "$dest"
            copied=$((copied + 1))
        elif cmp -s "$REPO_ROOT/$file" "$dest"; then
            same=$((same + 1))
        else
            # 一律不覆盖：目标里那份可能正被运行中的部署使用，静默覆盖等于替部署方改生产。
            drifted="$drifted$file"$'\n'
        fi
    done < <(export_file_list)

    log "交付面已导出：$target/docker（来源 $(git -C "$REPO_ROOT" rev-parse --short HEAD)）"
    log "  新增 $copied 个文件，内容一致跳过 $same 个，工作区已删除跳过 $skipped 个；排除目录：${EXPORT_EXCLUDED_DIRS// /、}"
    if [[ -n "$drifted" ]]; then
        warn "以下文件已存在且内容不同，均未覆盖——请 diff 后手工决定是否替换："
        while IFS= read -r file; do
            [[ -n "$file" ]] && printf '[deploy]   %s\n' "$file" >&2
        done <<<"$drifted"
    fi
    # 该组件无发布镜像、构建上下文是仓库根：交付面里既拉不到也构建不了（见该目录 README）。
    [[ -d "$target/docker/sandbox-dsh" ]] &&
        warn "交付面含 docker/sandbox-dsh/：它没有发布镜像、构建上下文是仓库根，在交付面里构建不了；不用它就保持 FENIX_FEATURE_SANDBOX_DSH=false"
    log "下一步（部署机上）：cd $target/docker && ./deploy.sh init && ./deploy.sh validate && ./deploy.sh deploy"
}

check_prerequisites() {
    command -v docker >/dev/null 2>&1 || die "未找到 docker：请先安装 Docker"
    docker compose version >/dev/null 2>&1 || die "未找到 docker compose（v2）：请升级 Docker"
    local version
    version="$(docker compose version --short 2>/dev/null | sed 's/^v//')"
    if [[ -n "$version" ]] && ! version_ge "$version" "2.20.0"; then
        die "Compose 版本为 ${version}：编排使用服务 profile 与 depends_on 健康条件，需要 ≥ 2.20.0"
    fi
    [[ -f "$TOP_COMPOSE" ]] || die "缺少主服务编排：$TOP_COMPOSE"
    [[ -f "$MAIN_ENV_FILE" ]] ||
        warn "缺少 ${MAIN_ENV_FILE#"$REPO_ROOT"/}（应用配置与密钥）：跑 ./docker/deploy.sh init 生成模板，缺失的必填键会在启动前报错"
}

# 列出脚本同目录下的部署配置文件（`*.env`，排除 .env 这类隐藏文件）。
list_dir_env_files() {
    find "$SCRIPT_DIR" -maxdepth 1 -type f -name '*.env' ! -name '.*' 2>/dev/null | sort
}

# 解析部署配置文件：默认就是同目录的 deploy.env（`init` 生成的那个）。
# 若它不存在而同目录恰好只有一份 `*.env`，就用那一份——部署方常按机器/环境命名（prod.env、machine-a.env）；
# 有多个候选则要求显式 --config，不替使用者猜。
resolve_config_file() {
    local candidates count
    if [[ -n "$CONFIG_EXPLICIT" ]]; then
        [[ -f "$CONFIG_FILE" ]] || die "--config 指定的配置文件不存在：$CONFIG_FILE"
        return 0
    fi
    [[ -f "$CONFIG_FILE" ]] && return 0
    candidates="$(list_dir_env_files)"
    count=0
    while IFS= read -r line; do
        [[ -n "$line" ]] && count=$((count + 1))
    done <<<"$candidates"
    case "$count" in
    0) return 1 ;;
    1)
        CONFIG_FILE="$candidates"
        log "使用同目录唯一的配置文件：${CONFIG_FILE#"$REPO_ROOT"/}（规范名是 docker/deploy.env；多份配置用 --config 指定）"
        return 0
        ;;
    *)
        warn "docker/ 下有多个配置文件，脚本不替你猜哪一份："
        while IFS= read -r line; do
            [[ -n "$line" ]] && printf '[deploy]   %s\n' "${line#"$REPO_ROOT"/}" >&2
        done <<<"$candidates"
        die "请用 --config <路径> 指定其中一份（或把要用的那份命名为 docker/deploy.env）"
        ;;
    esac
}

load_config() {
    load_env_file "$CONFIG_FILE"
    # 主服务 env（docker/main/.env）同时导出：与依赖编排两处同值的键（LITELLM_MASTER_KEY 等）由此提供，保证
    # 「随主服务启动」与「独立部署」两条路径取值一致（文档 §8.5）。RCS_URL / RCS_SECRET 不靠这里传：
    # 它们由 apply_dep_runtime_env 按主服务配置派生（同名不同义 / 与 REGISTRY_SECRET 同值，见 lib/config.sh）。
    load_env_file "$MAIN_ENV_FILE"
}

compose_top() {
    run docker compose -f "$TOP_COMPOSE" "$@"
}

compose_dep() {
    local name="$1"
    shift
    run docker compose -f "$SCRIPT_DIR/$name/docker-compose.yml" "$@"
}

# rustfs 数据目录的属主准备（up / deploy 启动前）。
#
# 为什么需要：rustfs 镜像以 uid/gid `10001` 运行，且**自身不做 chown**（postgres / mysql 镜像的 entrypoint
# 会 chown 自己的数据目录，rustfs 不会）。bind 目录由 compose 以 root 创建、或数据由 root 拷贝/rsync 而来时，
# 容器会以 `[FATAL] Io error: Permission denied (os error 13)` 反复重启，错误信息里看不出是属主问题（实测）。
# 主栈 OSS 恒启动；其他只处理本次要启动的依赖：`WORKFLOW` → 本栈自带的 docker/workflow/data/rustfs；`RAGFLOW` → 自带的
# docker/ragflow/data/rustfs（共享实例退役后，对象存储已回到各栈自带，见 docker-topology.md §5）。
# 只改**顶层目录**属主：rustfs 在挂载点下自建的子项天然归 10001；若数据是在别处以 root 递归拷贝来的，
# 需 `chown -R`（脚本不替部署方递归改写既有数据，只给命令）。非 root 运行时无法 chown，改为告警提示。
prepare_data_dirs() {
    local dirs=("$SCRIPT_DIR/main/oss-data") dir current
    if feature_enabled WORKFLOW; then dirs+=("$SCRIPT_DIR/workflow/data/rustfs"); fi
    if feature_enabled RAGFLOW; then dirs+=("$SCRIPT_DIR/ragflow/data/rustfs"); fi
    [[ ${#dirs[@]} -gt 0 ]] || return 0
    for dir in "${dirs[@]}"; do
        [[ -d "$dir" ]] || mkdir -p "$dir"
        current="$(stat -c '%u:%g' "$dir" 2>/dev/null || echo unknown)"
        [[ "$current" == "10001:10001" ]] && continue
        if [[ "$(id -u)" == "0" ]]; then
            log "准备 rustfs 数据目录属主 10001:10001：${dir#"$REPO_ROOT"/}"
            chown 10001:10001 "$dir" ||
                die "chown 10001:10001 失败：${dir#"$REPO_ROOT"/}（rustfs 以 10001 运行，属主不对会 Permission denied 重启）"
        else
            warn "rustfs 数据目录 ${dir#"$REPO_ROOT"/} 属主为 ${current}，需 10001:10001；当前非 root，无法自动处理，请执行："
            warn "  sudo chown -R 10001:10001 ${dir#"$REPO_ROOT"/}"
        fi
    done
}

cmd_up() {
    local profiles="" name
    # 干跑（config）不拦必填项：审计「将要执行什么」不应依赖配置是否已填齐。
    if ! validate_required_env; then
        [[ "$DRY_RUN" == "1" ]] &&
            warn "必填项校验未通过（干跑继续）：上面的键在真正启动前必须补齐" ||
            die "启动前校验未通过：见上面的必填项清单"
    fi
    # postgres / oss 恒启动；独立组件的数据库与对象存储继续由各自编排管理。
    if feature_enabled REDIS; then profiles="--profile redis"; fi

    # rustfs 的 bind 目录属主（见 prepare_data_dirs）：缺失/错属主会让容器重启循环，必须在起容器前处理。
    # 干跑只打印命令、不落盘，因此这里只在真正启动时执行。
    if [[ "$DRY_RUN" != "1" ]]; then
        prepare_data_dirs
    fi

    # 依赖项目以 external 方式接入 fenix-server，首次启动必须先由主项目创建网络。
    # 只起 postgres（rcs 的依赖），不提前起 rcs：观测依赖要赶在应用之前就绪。
    log "启动基础服务 postgres（创建 fenix-server 网络）"
    compose_top up -d postgres

    for name in $OBSERVABILITY_START_ORDER; do
        feature_enabled "$name" || continue
        apply_dep_runtime_env "$name"
        log "启动观测依赖：$name"
        compose_dep "$name" up -d
    done

    log "启动主服务项目：主服务 + 基础服务"
    # shellcheck disable=SC2086  # profiles 为空时不传参数，为空格分隔的固定值
    compose_top $profiles up -d

    for name in $(discover_deps); do
        feature_enabled "$name" || continue
        # 观测依赖已在主服务之前启动，避免重复 up。
        is_observability_dep "$name" && continue
        apply_dep_runtime_env "$name"
        log "启动依赖：$name"
        compose_dep "$name" up -d
    done

    log "启动完成，当前状态："
    cmd_ps
}

cmd_deploy() {
    validate_required_env || die "启动前校验未通过：见上面的必填项清单"
    # compose run 会启动 rcs 的依赖，必须在迁移首次触发 OSS 之前准备其 bind 目录。
    if [[ "$DRY_RUN" != "1" ]]; then prepare_data_dirs; fi
    log "1/4 拉取主服务镜像（tag 由 docker/main/.env 的 RCS_IMAGE_TAG 指定）"
    compose_top pull rcs

    log "2/4 DDL 迁移（镜像内 migrate.js，先于应用进程）"
    compose_top run --rm rcs bun migrate.js

    log "3/4 数据迁移（必须与应用使用相同的数据卷与配置）"
    # 独立数据迁移入口是较新版本才随镜像发布的能力：更早的发布镜像没有这个文件，它们在应用启动时
    # 自行执行数据迁移（host-startup 内置）。没有入口就跳过本步——否则部署会在旧镜像上永久卡住；
    # 有入口时 exec 保证失败即停（退出码原样传回，不让错误被 if 结构吞掉）。
    compose_top run --rm rcs sh -lc \
        'if [ -f data-migration-runner.js ]; then exec bun data-migration-runner.js; fi;
         echo "[deploy] 镜像内无 data-migration-runner.js（该发布版本在应用启动时执行数据迁移）：跳过本步"'

    log "4/4 启动环境"
    cmd_up
}

# 本项目的数据目录：全部是 bind 挂载（相对各自 compose 文件），没有命名卷。
# 主服务数据在 docker/main/ 下（与生产编排同目录）；dev 形态（根编排）的数据在仓库根，不归本脚本管。
data_dirs() {
    local name
    printf '%s\n' "$SCRIPT_DIR/main/data" "$SCRIPT_DIR/main/oss-data" "$SCRIPT_DIR/main/workflow" "$SCRIPT_DIR/main/workspaces"
    for name in $(discover_deps); do
        [[ -d "$SCRIPT_DIR/$name/data" ]] && printf '%s\n' "$SCRIPT_DIR/$name/data"
    done
    return 0
}

# 删除数据目录是破坏性操作：先把清单打全，只有显式 --yes 才真删（脚本不替使用者承担数据丢失）。
purge_data_dirs() {
    local confirmed="$1" dir
    if [[ "$confirmed" != "1" ]]; then
        log "以下数据目录不会被删除（未加 --yes，只列出）："
        while IFS= read -r dir; do
            printf '[deploy]   %s\n' "${dir#"$REPO_ROOT"/}"
        done < <(data_dirs)
        log "确认要删除请重跑：./docker/deploy.sh down --purge-data --yes"
        return 0
    fi
    while IFS= read -r dir; do
        if [[ -d "$dir" ]]; then
            log "删除数据目录：${dir#"$REPO_ROOT"/}"
            rm -rf "$dir"
        fi
    done < <(data_dirs)
}

cmd_down() {
    local order="" observability_order="" name purge=0 confirmed=0 arg
    for arg in "$@"; do
        case "$arg" in
            --purge-data) purge=1 ;;
            --yes) confirmed=1 ;;
            *) die "未知参数：${arg}（可用：--purge-data --yes）" ;;
        esac
    done

    for name in $(discover_deps); do
        feature_enabled "$name" || continue
        # 观测依赖不参与这里的逆序累积：它们的顺序由 OBSERVABILITY_STOP_ORDER 显式给出。
        is_observability_dep "$name" && continue
        order="$name $order" # 逆序累积：先停后加的依赖
    done
    for name in $OBSERVABILITY_STOP_ORDER; do
        feature_enabled "$name" || continue
        observability_order="$observability_order $name"
    done

    # 应用先停止并排空；此时 Collector/OO 仍可用，退出日志与 Span 可完成最后一次 flush。
    log "停止主服务应用（保留观测依赖）"
    local rcs_container=""
    if [[ "$DRY_RUN" != "1" ]]; then
        rcs_container="$(compose_top ps -q rcs || true)"
    fi
    # shellcheck disable=SC2086  # profile 参数是空格分隔的固定值
    compose_top --profile redis stop rcs
    warn_if_rcs_stop_unclean "$rcs_container"

    for name in $order; do
        log "停止依赖：$name"
        compose_dep "$name" down
    done

    if [[ -n "$observability_order" ]]; then
        # 等待窗口只服务 Collector 的 batch 导出；只启用 OO 时没有可等的采集端，直接停。
        if [[ " $observability_order " == *" $OBSERVABILITY_DRAIN_DEP "* ]]; then
            # Collector 自己的 stop 宽限期会继续冲刷出口队列，最后才停 OO；持久队列已落盘。
            log "应用已排空，等待观测出口排空 5s 后停止观测依赖"
            sleep 5
        fi
        for name in $observability_order; do
            log "停止观测依赖：$name"
            compose_dep "$name" down
        done
    fi

    log "停止主服务项目并清理网络"
    # 一律带上全部 profile：`down` 的语义是「停掉这个项目」，而 profile 门控的服务（redis）在开关已关闭时
    # 不会随裸 `down` 停掉，会留下来占用 fenix-server 网络（网络删不掉、名字仍被解析）。带全 profile
    # 让 down 与 up 可停的集合一致。网络只能在观测依赖停止后删除。
    # shellcheck disable=SC2086  # profile 参数是空格分隔的固定值
    compose_top --profile redis down

    if [[ "$purge" == "1" ]]; then
        purge_data_dirs "$confirmed"
    fi
}

cmd_ps() {
    local name
    log "主服务项目状态："
    compose_top ps
    for name in $(discover_deps); do
        if feature_enabled "$name"; then
            log "依赖 $name 状态："
            compose_dep "$name" ps
        fi
    done
}

cmd_logs() {
    local target="${1:-}"
    [[ -n "$target" ]] || die "用法：deploy.sh logs <rcs|依赖目录名> [--follow]"
    shift
    if [[ "$target" == "rcs" ]]; then
        compose_top logs "$@" rcs
    elif [[ -f "$SCRIPT_DIR/$target/docker-compose.yml" ]]; then
        compose_dep "$target" logs "$@"
    else
        die "未知日志目标：${target}（可用：rcs 或 docker/ 下的依赖目录名）"
    fi
}

# 交付面守卫：`docker/` 落在 git 工作区里时，配置与发布一律拒做。编排与脚本都受版本控制，在仓库里起来的
# 那套环境会被下一次 `git pull` / 切分支 / `git clean` 就地改写——容器按新编排重建，而配置面（deploy.env、
# 各 .env）与数据目录还停在旧结构上，故障现场很难归因。交付面由 `./docker/deploy.sh export <目标目录>` 产
# 出到仓库外，之后所有命令都在那份副本里执行。
# 判定直接问 git（`rev-parse --show-toplevel`）而不是看外层有没有 `.git`：worktree / submodule 的 `.git`
# 是文件不是目录，且脚本可能落在仓库深处，git 给出的答案对两者都成立。部署机上通常没有 git，此时判定自动
# 放行。停止与查看（down / ps / logs）只告警不阻塞：应急时不该被守卫挡在门外。
guard_worktree() {
    local cmd="$1" mode="$2" top_level message
    top_level="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
    [[ -n "$top_level" ]] || return 0
    message="docker/ 位于 git 工作区（${top_level}）内：${cmd} 必须在交付面里执行，先在仓库里跑 ./docker/deploy.sh export <目标目录>，再到 <目标目录>/docker 下执行同一命令——在仓库工作区里部署会被下一次拉取、切分支或 clean 就地改写运行中的编排"
    if [[ "$mode" == "warn" ]]; then
        warn "$message"
        return 0
    fi
    die "$message"
}

main() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --config)
                [[ $# -ge 2 ]] || die "--config 需要一个路径"
                CONFIG_FILE="$2"
                CONFIG_EXPLICIT=1
                shift 2
                ;;
            -h | --help)
                usage
                return 0
                ;;
            *) break ;;
        esac
    done

    local cmd="${1:-up}"
    shift || true

    # 交付面守卫（见 guard_worktree）：配置与发布阻塞，停止与查看只告警。
    case "$cmd" in
        init | validate | up | deploy | config) guard_worktree "$cmd" block ;;
        down | ps | logs) guard_worktree "$cmd" warn ;;
    esac

    # init / export 是仅有的两条不需要 docker 与既有配置的命令：前者把配置模板落成实文件，后者产出交付面
    # （部署机上的第一份文件就来自它，不能反过来要求先有配置）。
    case "$cmd" in
        init)
            cmd_init "$@"
            return 0
            ;;
        export)
            cmd_export "$@"
            return 0
            ;;
    esac

    resolve_config_file || die "缺少部署配置 ${CONFIG_FILE}（首次使用：./docker/deploy.sh init）"
    check_prerequisites
    load_config
    validate_config

    # 模块声明键的部署期生成（与 init 里的调用同一套）：它不在必填项扫描面上，缺失时 rcs 会以启动失败收场。
    # `validate` 只做校验、`config` 干跑只打印命令，两者都不写盘；`deploy` 在拉镜像与迁移之前就要有值。
    case "$cmd" in
        up | deploy) ensure_workflow_platform_account_email ;;
    esac

    case "$cmd" in
        validate) cmd_validate "$@" ;;
        up) cmd_up "$@" ;;
        deploy) cmd_deploy "$@" ;;
        down) cmd_down "$@" ;;
        ps) cmd_ps "$@" ;;
        logs) cmd_logs "$@" ;;
        config)
            DRY_RUN=1
            cmd_up "$@"
            ;;
        *)
            usage
            die "未知命令：$cmd"
            ;;
    esac
}

main "$@"
