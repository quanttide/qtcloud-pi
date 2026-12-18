# 用 quanttide-platform 的系统级 VPC 建 Agent Sandbox PrivateLink 终端节点。
# Agent Sandbox 本身没有官方 Terraform resource：服务沙箱由 CI 中的
# scripts/deploy-sandbox.mjs 通过 E2B SDK 创建，这里只管理私网接入网络。
data "terraform_remote_state" "platform" {
  backend = "oss"

  config = {
    bucket = var.platform_state_bucket
    key    = var.platform_state_key
    region = var.region
  }
}

locals {
  platform = data.terraform_remote_state.platform.outputs
}

resource "alicloud_privatelink_vpc_endpoint" "sandbox" {
  vpc_id                       = local.platform.vpc_id
  service_name                 = var.service_name
  service_region_id            = var.service_region_id
  vpc_endpoint_name            = var.endpoint_name
  endpoint_description         = "qtcloud-pi Agent Sandbox 私网接入"
  endpoint_type                = "Interface"
  security_group_ids           = [local.platform.security_group_id]
  resource_group_id            = local.platform.resource_group_id
  zone_private_ip_address_count = 1

  tags = {
    project     = var.project
    environment = var.environment
  }
}

resource "alicloud_privatelink_vpc_endpoint_zone" "sandbox" {
  endpoint_id = alicloud_privatelink_vpc_endpoint.sandbox.id
  vswitch_id  = local.platform.vswitch_id_h
  zone_id     = var.endpoint_zone
}
