# ================================================================
# qtcloud-pi 独占 NAS（环境级隔离）
# 一环境一个独立文件系统，不与其他应用共享；当前仅 prod。
# Pi 会话事实、记忆、工作区的在线权威存储（存算分离）
# 规范见 docs/dev-guide/provider.md §2.1
# ================================================================

resource "alicloud_nas_access_group" "pi" {
  access_group_name = "${local.app_name_prefix}-nas"
  access_group_type = "Vpc"
  description       = "qtcloud-pi-prod-nas-access"
}

resource "alicloud_nas_access_rule" "pi" {
  access_group_name = alicloud_nas_access_group.pi.access_group_name
  source_cidr_ip    = "10.0.0.0/16"
  rw_access_type    = "RDWR"
  user_access_type  = "no_squash"
}

# 通用型性能 NFS：Pi 会话写需要文件锁与原子 rename；单写者，不做多副本共享写
resource "alicloud_nas_file_system" "pi" {
  protocol_type     = "NFS"
  storage_type      = "Performance"
  description       = "qtcloud-pi-prod-nas"
  resource_group_id = local.platform.resource_group_id

  lifecycle {
    prevent_destroy = true
  }

  tags = {
    project     = var.project
    environment = var.environment
    service     = "qtcloud-pi"
  }
}

# 挂载点放在应用主交换机（与 FC vpc_config 同一 vSwitch，不使用 PrivateLink 的 vswitch_id_h）
resource "alicloud_nas_mount_target" "pi" {
  file_system_id    = alicloud_nas_file_system.pi.id
  vswitch_id        = local.platform.vswitch_id
  access_group_name = alicloud_nas_access_group.pi.access_group_name
  network_type      = "Vpc"
}

output "pi_nas_file_system_id" {
  description = "qtcloud-pi 独占 NAS 文件系统 ID"
  value       = alicloud_nas_file_system.pi.id
}
