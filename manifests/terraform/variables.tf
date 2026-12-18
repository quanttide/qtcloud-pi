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
