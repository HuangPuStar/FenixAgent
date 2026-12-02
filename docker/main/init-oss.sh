#!/bin/sh
# RustFS 1.0.1 自带 SigV4 curl；只在启动 job 使用管理员凭据，应用只拿 workspace 前缀的对象权限。
set -eu
umask 077
: "${OSS_ROOT_ACCESS_KEY:?OSS_ROOT_ACCESS_KEY must be explicitly configured}"
: "${OSS_ROOT_SECRET_KEY:?OSS_ROOT_SECRET_KEY must be explicitly configured}"
: "${RCS_S3_ACCESS_KEY_ID:?RCS_S3_ACCESS_KEY_ID must be explicitly configured}"
: "${RCS_S3_SECRET_ACCESS_KEY:?RCS_S3_SECRET_ACCESS_KEY must be explicitly configured}"
: "${S3_ENDPOINT:?S3_ENDPOINT must be the internal OSS origin}"
: "${RCS_S3_REGION:?RCS_S3_REGION must be explicitly configured}"
: "${RCS_BASE_URL:?RCS_BASE_URL must identify the console origin}"
BUCKET="${RCS_FILE_TRANSFER_S3_BUCKET:-fenix-transfers}"

fail() { echo "OSS initialization failed: $*" >&2; exit 1; }
# 限定机器生成的凭据字符，保证 query/JSON/curl 配置不会产生转义歧义；部署时用 openssl rand -hex。
for value in "$OSS_ROOT_ACCESS_KEY" "$OSS_ROOT_SECRET_KEY" "$RCS_S3_ACCESS_KEY_ID" "$RCS_S3_SECRET_ACCESS_KEY"; do
    case "$value" in *[!a-zA-Z0-9_-]*|'') fail 'credentials must use only letters, digits, underscore or hyphen' ;; esac
done
[ ${#OSS_ROOT_SECRET_KEY} -ge 32 ] && [ ${#RCS_S3_SECRET_ACCESS_KEY} -ge 32 ] || fail 'random secrets must contain at least 32 characters'
[ "$OSS_ROOT_ACCESS_KEY" != "$RCS_S3_ACCESS_KEY_ID" ] || fail 'application and administrator access keys must differ'
printf '%s' "$BUCKET" | grep -Eq '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$' || fail 'invalid transfer bucket name'
printf '%s' "$RCS_S3_REGION" | grep -Eq '^[a-z0-9-]+$' || fail 'invalid S3 region'

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT HUP INT TERM
# curl 从权限 0600 的临时配置读管理员凭据，避免将密钥留在请求参数或错误输出中。
printf 'user = "%s:%s"\n' "$OSS_ROOT_ACCESS_KEY" "$OSS_ROOT_SECRET_KEY" >"$WORK/auth"
api() {
    curl -sS --max-time 30 --config "$WORK/auth" --aws-sigv4 "aws:amz:${RCS_S3_REGION}:s3" \
        -o "$WORK/response" -w '%{http_code}' "$@"
}
require_status() {
    expected="$1"; stage="$2"; shift 2
    status="$(api "$@")" || fail "$stage could not reach OSS"
    [ "$status" = "$expected" ] || fail "$stage returned HTTP $status (expected $expected)"
}
put_xml() {
    file="$1"; resource="$2"
    digest="$(md5sum "$file" | cut -d ' ' -f 1 | xxd -r -p | base64 | tr -d '\n')"
    require_status 200 "$resource" -X PUT -H 'Content-Type: application/xml' -H "Content-MD5: $digest" --data-binary "@$file" "${S3_ENDPOINT}/${BUCKET}?${resource}"
}

# /health 会先于 IAM/对象层就绪；使用带签名的桶列表确认完整 S3 启动完成，等待上限约 60 秒。
attempt=0
while :; do
    status="$(api --max-time 2 "${S3_ENDPOINT}/")" || status=000
    [ "$status" = 200 ] && break
    attempt=$((attempt + 1))
    [ "$attempt" -lt 15 ] || fail "S3 readiness returned HTTP $status"
    sleep 2
done
status="$(api --head "${S3_ENDPOINT}/${BUCKET}")" || fail 'bucket lookup could not reach OSS'
case "$status" in
200) ;;
404)
    status="$(api -X PUT "${S3_ENDPOINT}/${BUCKET}")" || fail 'bucket creation could not reach OSS'
    case "$status" in
    200)
        cat >"$WORK/ownership.xml" <<'XML'
<Tagging xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><TagSet><Tag><Key>fenix-purpose</Key><Value>workspace-file-transfers-v1</Value></Tag></TagSet></Tagging>
XML
        put_xml "$WORK/ownership.xml" tagging
        ;;
    409) ;; # 并发初始化可能先创建桶；仍须通过下面的已有桶标记校验。
    *) fail "bucket creation returned HTTP $status" ;;
    esac
    ;;
*) fail "bucket lookup returned HTTP $status" ;;
esac
# 只有本次新建并标记的桶，或已明确标记的专用桶，才允许覆盖整桶回收策略；管理员可读并不代表允许接管。
status="$(api "${S3_ENDPOINT}/${BUCKET}?tagging")" || fail 'bucket ownership marker could not be read'
[ "$status" = 200 ] || fail 'refusing unmarked transfer bucket; verify dedicated ownership before initializing'
tr -d '[:space:]' <"$WORK/response" | grep -Fq '<Tag><Key>fenix-purpose</Key><Value>workspace-file-transfers-v1</Value></Tag>' ||
    fail 'refusing unmarked or foreign transfer bucket; dedicated ownership marker does not match'
require_status 200 'bucket ownership' "${S3_ENDPOINT}/${BUCKET}?list-type=2&max-keys=0"
status="$(api -X DELETE "${S3_ENDPOINT}/${BUCKET}?policy")" || fail 'private policy reset could not reach OSS'
case "$status" in 204|404) ;; *) fail "private policy reset returned HTTP $status" ;; esac
require_status 200 'private bucket ACL' -X PUT -H 'x-amz-acl: private' "${S3_ENDPOINT}/${BUCKET}?acl"

cat >"$WORK/lifecycle.xml" <<'XML'
<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ID>expire-temporary-transfers</ID><Filter><Prefix></Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>
XML
put_xml "$WORK/lifecycle.xml" lifecycle
printf '<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><CORSRule>' >"$WORK/cors.xml"
origins="${OSS_CORS_ORIGINS:-$RCS_BASE_URL}"
previous_ifs="$IFS"; IFS=,
for origin in $origins; do
    printf '%s' "$origin" | grep -Eq '^https?://[a-zA-Z0-9.-]+(:[0-9]+)?$' || fail 'CORS origins must be exact HTTP(S) origins without paths or wildcards'
    printf '<AllowedOrigin>%s</AllowedOrigin>' "$origin" >>"$WORK/cors.xml"
done
IFS="$previous_ifs"
printf '<AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>Content-Type</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>300</MaxAgeSeconds></CORSRule></CORSConfiguration>' >>"$WORK/cors.xml"
put_xml "$WORK/cors.xml" cors

cat >"$WORK/policy.json" <<JSON
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetObject","s3:PutObject"],"Resource":["arn:aws:s3:::${BUCKET}/workspace/*"]}]}
JSON
require_status 200 'application policy' -X PUT -H 'Content-Type: application/json' --data-binary "@$WORK/policy.json" "${S3_ENDPOINT}/rustfs/admin/v3/add-canned-policy?name=fenix-file-transfer"
printf '{"secretKey":"%s","status":"enabled"}' "$RCS_S3_SECRET_ACCESS_KEY" >"$WORK/user.json"
require_status 200 'application user' -X PUT -H 'Content-Type: application/json' --data-binary "@$WORK/user.json" "${S3_ENDPOINT}/rustfs/admin/v3/add-user?accessKey=${RCS_S3_ACCESS_KEY_ID}"
require_status 200 'application policy attachment' -X PUT "${S3_ENDPOINT}/rustfs/admin/v3/set-user-or-group-policy?policyName=fenix-file-transfer&userOrGroup=${RCS_S3_ACCESS_KEY_ID}&isGroup=false"
echo "OSS initialization complete: private transfer bucket, CORS, one-day expiry and restricted application credentials are ready."
