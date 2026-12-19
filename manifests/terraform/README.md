# qtcloud-pi 部署选型（IaC）

`qtcloud-pi` 运行在阿里云 Agent Sandbox 极速版的服务沙箱中（默认存活 1 小时），Pi 运行时由服务通过 E2B SDK 创建。

## 管理边界

- **Terraform（本目录）**：Agent Sandbox 的 PrivateLink 终端节点，挂在 `quanttide-platform` 的系统级 VPC 下，供 `qtcloud-provider` 经内网访问。
- **CI / 部署脚本**：`scripts/deploy-sandbox.mjs` 使用 `qtcloud-pi-service` 模板创建服务沙箱、上传构建产物、启动 Hono 服务，并在健康后清理旧服务沙箱；
- **Agent Sandbox 控制面资源**（模板、API Key）：当前 `aliyun/alicloud` Terraform provider 没有对应 resource，使用 `aliyun sandbox` CLI 管理，见 [provider 开发指南](../../docs/dev-guide/provider.md)。

## 使用

```sh
terraform init \
  -backend-config="bucket=quanttide-terraform-state" \
  -backend-config="key=qtcloud-pi/terraform.tfstate" \
  -backend-config="region=cn-hangzhou"
terraform plan
terraform apply
```

`quanttide-platform` 的 VPC 交换机使用 `cn-hangzhou-k`；Agent Sandbox PrivateLink 在 `cn-hangzhou` 只支持 g、h、i，因此平台额外提供了 `cn-hangzhou-h` 交换机 `vswitch_id_h`。终端节点安全组复用平台安全组，并已放行 VPC 网段到 443。

服务沙箱的私网访问地址形如：

```text
https://3000-<sandbox-id>.cn-hangzhou-vpc.sandbox.aliyuncs.com
```

终端节点创建后，`qtcloud-provider` 的 FC 需要挂到同一个 VPC 才能通过该地址访问。
