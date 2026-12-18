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
