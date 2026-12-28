variable "region" {
  description = "阿里云地域"
  type        = string
  default     = "cn-hangzhou"
}

variable "project" {
  description = "项目名（资源命名前缀与标签）"
  type        = string
  default     = "qtcloud-pi"
}

variable "environment" {
  description = "环境：dev / prod"
  type        = string
  default     = "prod"
}

variable "platform_state_bucket" {
  description = "quanttide-platform 远程状态桶"
  type        = string
  default     = "quanttide-terraform-state"
}

variable "platform_state_key" {
  description = "quanttide-platform 远程状态 key"
  type        = string
  default     = "quanttide-platform/terraform.tfstate"
}

variable "service_name" {
  description = "Agent Sandbox PrivateLink 终端节点服务名"
  type        = string
  default     = "com.aliyuncs.privatelink.cn-hangzhou.sandbox"
}

variable "service_region_id" {
  description = "Agent Sandbox 终端节点服务地域"
  type        = string
  default     = "cn-hangzhou"
}

variable "endpoint_name" {
  description = "PrivateLink 终端节点名称"
  type        = string
  default     = "qtcloud-pi-provider-vpc"
}

variable "endpoint_zone" {
  description = "终端节点可用区（cn-hangzhou 仅支持 g、h、i）"
  type        = string
  default     = "cn-hangzhou-h"
}

# ---- provider（FC 容器函数）----

variable "image" {
  description = "provider 的 FC 容器镜像（ACR 地址）。由 deploy workflow 注入"
  type        = string
  default     = ""
}

variable "pi_port" {
  description = "provider 容器监听端口"
  type        = number
  default     = 3000
}

variable "fc_cpu" {
  description = "FC 函数 CPU（vCPU）（v0.1.2 存算分离起步值 2，按实测调）"
  type        = number
  default     = 2
}

variable "fc_memory" {
  description = "FC 函数内存（MB）（v0.1.2 存算分离起步值 4096，按实测调）"
  type        = number
  default     = 4096
}

variable "fc_disk_size" {
  description = "FC 函数临时磁盘大小（MB）"
  type        = number
  default     = 512
}

variable "fc_timeout" {
  description = "FC 函数超时（秒）（v0.1.2 存算分离起步值 1800，按实测调）"
  type        = number
  default     = 1800
}

variable "fc_instance_concurrency" {
  description = "FC 单实例并发请求数（v0.1.2 存算分离起步值 2，按实测调）"
  type        = number
  default     = 2
}

variable "fc_internet_access" {
  description = "是否允许 FC 函数访问公网（控制面与沙箱域名走 VPC 私网，默认关闭）"
  type        = bool
  default     = false
}

variable "e2b_api_key" {
  description = "Agent Sandbox API Key（E2B_API_KEY）"
  type        = string
  sensitive   = true
  default     = ""
}

variable "deepseek_api_key" {
  description = "Pi 模型凭据（DEEPSEEK_API_KEY）"
  type        = string
  sensitive   = true
  default     = ""
}

variable "gitea_base_url" {
  description = "自托管 Gitea 地址（GITEA_BASE_URL）"
  type        = string
  default     = ""
}

variable "gitea_token" {
  description = "Gitea 机器账号 PAT（GITEA_TOKEN）"
  type        = string
  sensitive   = true
  default     = ""
}

variable "e2b_api_url" {
  description = "Agent Sandbox 控制面 API（默认 VPC 私网地址）"
  type        = string
  default     = "https://api.cn-hangzhou-vpc.sandbox.aliyuncs.com"
}

variable "e2b_domain" {
  description = "Agent Sandbox 数据面私网域名"
  type        = string
  default     = "cn-hangzhou-vpc.sandbox.aliyuncs.com"
}

variable "agent_template" {
  description = "Pi 运行时沙箱模板"
  type        = string
  default     = "base"
}

variable "pi_model" {
  description = "Pi 模型"
  type        = string
  default     = "deepseek/deepseek-flash"
}

# ---- v0.1.2 存算分离存储底座 ----

variable "db_name" {
  description = "RDS 数据库名（创建在系统级共享实例上）"
  type        = string
  default     = "qtcloud_pi"
}

variable "db_username" {
  description = "RDS 数据库账号名"
  type        = string
  default     = "qtcloud_pi"
}

variable "db_password" {
  description = "RDS 数据库账号密码（8-32 位，含大小写字母与数字）"
  type        = string
  sensitive   = true
}

variable "oss_bucket_name" {
  description = "qtcloud-pi 数据桶名（OSS 全局唯一）：归档、导出与产物交换"
  type        = string
  default     = "qtcloud-pi-data"
}

variable "fc_nas_user_id" {
  description = "FC 挂载 NAS 和运行 Pi 容器使用的 UID"
  type        = number
  default     = 1000
}

variable "fc_nas_group_id" {
  description = "FC 挂载 NAS 和运行 Pi 容器使用的 GID"
  type        = number
  default     = 1000
}

variable "nas_mount_dir" {
  description = "独占 NAS 导出根直接挂载到该目录；会话目录为其下 sessions/<piSessionId>/{agent,workspace}"
  type        = string
  default     = "/mnt/qtcloud-pi"
}
