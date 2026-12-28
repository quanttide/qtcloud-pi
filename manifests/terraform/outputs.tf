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

output "pi_nas_mount_domain" {
  description = "qtcloud-pi NAS 挂载点域名（:/ 为远端导出根）"
  value       = alicloud_nas_mount_target.pi.mount_target_domain
}

output "pi_rds_db_name" {
  description = "qtcloud-pi 应用数据库名（共享 RDS 实例上的独立库）"
  value       = alicloud_db_database.this.data_base_name
}

output "pi_oss_bucket" {
  description = "qtcloud-pi 数据桶名（归档、导出与产物交换）"
  value       = alicloud_oss_bucket.data.bucket
}
