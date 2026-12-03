#!/bin/sh
# Compose 需允许旧 env 执行只读/停止操作；凭据门禁放在 OSS 真正启动前，防止镜像回退到内置口令。
set -eu
: "${RUSTFS_ACCESS_KEY:?RUSTFS_ACCESS_KEY must be explicitly configured through OSS_ROOT_ACCESS_KEY}"
: "${RUSTFS_SECRET_KEY:?RUSTFS_SECRET_KEY must be explicitly configured through OSS_ROOT_SECRET_KEY}"
case "$RUSTFS_ACCESS_KEY$RUSTFS_SECRET_KEY" in *[!a-zA-Z0-9_-]*) echo 'OSS credentials must use letters, digits, underscore or hyphen' >&2; exit 1 ;; esac
[ ${#RUSTFS_SECRET_KEY} -ge 32 ] || { echo 'OSS_ROOT_SECRET_KEY must contain at least 32 random characters' >&2; exit 1; }
exec /entrypoint.sh rustfs
