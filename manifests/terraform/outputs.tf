output "endpoint_id" {
  description = "PrivateLink 终端节点 ID"
  value       = alicloud_privatelink_vpc_endpoint.sandbox.id
}

output "endpoint_domain" {
  description = "PrivateLink 终端节点域名"
  value       = alicloud_privatelink_vpc_endpoint.sandbox.endpoint_domain
}

output "vpc_id" {
  description = "终端节点所在 VPC"
  value       = alicloud_privatelink_vpc_endpoint.sandbox.vpc_id
}

output "fc_function_name" {
  description = "qtcloud-pi provider 的 FC 函数名"
  value       = alicloud_fcv3_function.this.function_name
}

output "fc_http_intranet_url" {
  description = "qtcloud-pi provider 的 FC 内网 HTTP 触发器地址（qtcloud-work 的 QTCLOUD_PI_BASE_URL）"
  value       = try(alicloud_fcv3_trigger.http.http_trigger[0].url_intranet, "尚未创建")
}
