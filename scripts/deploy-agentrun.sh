#!/usr/bin/env bash
set -euo pipefail

# 部署 qtcloud-pi provider 到阿里云 AgentRun AgentRuntime。
# 前置条件：
# 1. 已完成 AgentRun 服务关联角色授权（AliyunServiceRoleForAgentRun 等）；
# 2. 已准备存放代码包的 OSS 桶；
# 3. 已在服务所在 VPC 创建 Agent Sandbox 的 PrivateLink 终端节点；
# 4. 本机已安装并配置 aliyun CLI 与 ossutil。

REGION="${REGION:-cn-hangzhou}"
WORKSPACE_ID="${WORKSPACE_ID:-7623b6a7-4302-5db0-b771-bc58a4a04102}"
RUNTIME_NAME="${RUNTIME_NAME:-qtcloud-pi-provider}"
ENDPOINT_NAME="${ENDPOINT_NAME:-qtcloud-pi-provider-endpoint}"
RUNTIME_CPU="${RUNTIME_CPU:-1}"
RUNTIME_MEMORY="${RUNTIME_MEMORY:-2048}"
SERVICE_PORT="${SERVICE_PORT:-3000}"
OSS_OBJECT_NAME="${OSS_OBJECT_NAME:-qtcloud-pi-provider.zip}"
E2B_API_URL="${E2B_API_URL:-https://api.cn-hangzhou-vpc.sandbox.aliyuncs.com}"
E2B_DOMAIN="${E2B_DOMAIN:-cn-hangzhou-vpc.sandbox.aliyuncs.com}"
AGENT_TEMPLATE="${AGENT_TEMPLATE:-base}"
PI_MODEL="${PI_MODEL:-deepseek/deepseek-flash}"

: "${OSS_BUCKET_NAME:?需要设置 OSS_BUCKET_NAME}"
: "${VPC_ID:?需要设置 VPC_ID}"
: "${VSWITCH_ID:?需要设置 VSWITCH_ID}"
: "${SECURITY_GROUP_ID:?需要设置 SECURITY_GROUP_ID}"
: "${E2B_API_KEY:?需要设置 E2B_API_KEY}"
: "${DEEPSEEK_API_KEY:?需要设置 DEEPSEEK_API_KEY}"

if ! aliyun agentrun list-workspaces >/dev/null 2>&1; then
  echo "AgentRun 不可用：请先完成 AgentRun 服务关联角色授权（AliyunServiceRoleForAgentRun 等）" >&2
  exit 1
fi

npm ci
npm run build

rm -rf dist-package qtcloud-pi-provider.zip
mkdir -p dist-package
cp package.json package-lock.json dist-package/
cp -R dist dist-package/
(cd dist-package && npm ci --omit=dev >/dev/null)
(cd dist-package && zip -qr ../qtcloud-pi-provider.zip .)

ossutil cp -f qtcloud-pi-provider.zip "oss://${OSS_BUCKET_NAME}/${OSS_OBJECT_NAME}"

export E2B_API_KEY DEEPSEEK_API_KEY E2B_API_URL E2B_DOMAIN AGENT_TEMPLATE PI_MODEL
ENV_JSON=$(python3 - <<'PY'
import json, os
print(json.dumps({
    "E2B_API_KEY": os.environ["E2B_API_KEY"],
    "DEEPSEEK_API_KEY": os.environ["DEEPSEEK_API_KEY"],
    "E2B_API_URL": os.environ["E2B_API_URL"],
    "E2B_DOMAIN": os.environ["E2B_DOMAIN"],
    "AGENT_TEMPLATE": os.environ["AGENT_TEMPLATE"],
    "PI_MODEL": os.environ["PI_MODEL"],
}))
PY
)

CREATE_OUTPUT=$(aliyun agentrun create-agent-runtime \
  --region "$REGION" \
  --workspace-id "$WORKSPACE_ID" \
  --agent-runtime-name "$RUNTIME_NAME" \
  --artifact-type Code \
  --cpu "$RUNTIME_CPU" \
  --memory "$RUNTIME_MEMORY" \
  --port "$SERVICE_PORT" \
  --network-configuration "{\"networkMode\":\"VPC\",\"vpcId\":\"${VPC_ID}\",\"vswitchIds\":[\"${VSWITCH_ID}\"],\"securityGroupId\":\"${SECURITY_GROUP_ID}\"}" \
  --code-configuration "{\"language\":\"nodejs22\",\"command\":[\"node\",\"dist/index.js\"],\"ossBucketName\":\"${OSS_BUCKET_NAME}\",\"ossObjectName\":\"${OSS_OBJECT_NAME}\"}" \
  --environment-variables "$ENV_JSON" \
  --health-check-configuration '{"httpGetUrl":"/health","initialDelaySeconds":10,"periodSeconds":10,"timeoutSeconds":3,"failureThreshold":3,"successThreshold":1}')

echo "$CREATE_OUTPUT"

RUNTIME_ID=$(printf '%s' "$CREATE_OUTPUT" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("data",{}).get("agentRuntimeId","") or d.get("agentRuntimeId",""))')
if [ -z "$RUNTIME_ID" ]; then
  echo "未能从创建结果解析 agentRuntimeId" >&2
  exit 1
fi

aliyun agentrun create-agent-runtime-endpoint \
  --region "$REGION" \
  --agent-runtime-id "$RUNTIME_ID" \
  --agent-runtime-endpoint-name "$ENDPOINT_NAME" \
  --disable-public-network-access true \
  --scaling-config '{"minInstances":1}'
