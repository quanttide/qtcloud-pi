# qtcloud-pi 部署选型（IaC）

`qtcloud-pi` 的 provider 服务运行在阿里云 FC 3.0 按量函数中（空闲缩容到 0），Pi 运行时通过 E2B SDK 按 Agent 创建与释放。

## 管理边界

- **Terraform（本目录）**：FC 3.0 函数与内网 HTTP 触发器、应用级 RAM 角色，以及 Agent Sandbox 的 PrivateLink 终端节点（挂在 `quanttide-platform` 系统级 VPC 下）。
- **CI**：`.github/workflows/deploy.yml` 构建容器镜像推送 ACR，再 Terraform apply 更新函数与触发器，并输出内网访问地址。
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

FC 函数使用 0.5 vCPU / 512 MB，函数超时 300 秒，HTTP 触发器关闭公网访问（`disableURLInternet = true`）。`quanttide-platform` 的 VPC 交换机使用 `cn-hangzhou-k`；Agent Sandbox PrivateLink 在 `cn-hangzhou` 只支持 g、h、i，因此平台额外提供了 `cn-hangzhou-h` 交换机 `vswitch_id_h`。FC 函数与终端节点都在同一 VPC，`qtcloud-work` 通过 Terraform output `fc_http_intranet_url` 访问 provider。
