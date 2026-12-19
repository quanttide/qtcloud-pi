# FC 默认角色：允许 FC 服务挂载弹性网卡访问 VPC（应用级）
resource "alicloud_ram_role" "fc" {
  role_name = "${local.app_name_prefix}-fc"
  assume_role_policy_document = jsonencode({
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = { Service = ["fc.aliyuncs.com"] }
    }]
    Version = "1"
  })
  description = "Function Compute 默认角色（qtcloud-pi）"
}

resource "alicloud_ram_role_policy_attachment" "fc_vpc" {
  policy_name = "AliyunECSNetworkInterfaceManagementAccess"
  policy_type = "System"
  role_name   = alicloud_ram_role.fc.role_name
}

# 函数计算（FC 3.0）：qtcloud-pi provider 按量运行，空闲缩容到 0，
# 运行时沙箱由 provider 通过 E2B SDK 按需创建与释放。
resource "alicloud_fcv3_function" "this" {
  depends_on = [alicloud_ram_role_policy_attachment.fc_vpc]

  function_name        = local.app_name_prefix
  description          = "qtcloud-pi provider 服务（Pi Agent 薄适配，按需调用）"
  runtime              = "custom-container"
  handler              = "index.handler"
  cpu                  = var.fc_cpu
  memory_size          = var.fc_memory
  disk_size            = var.fc_disk_size
  timeout              = var.fc_timeout
  instance_concurrency = var.fc_instance_concurrency
  internet_access      = var.fc_internet_access
  role                 = alicloud_ram_role.fc.arn
  resource_group_id    = local.platform.resource_group_id

  vpc_config {
    vpc_id            = local.platform.vpc_id
    vswitch_ids       = [local.platform.vswitch_id]
    security_group_id = local.platform.security_group_id
  }

  custom_container_config {
    image = var.image
    port  = var.pi_port

    health_check_config {
      http_get_url          = "/health"
      initial_delay_seconds = 10
      period_seconds        = 10
      timeout_seconds       = 3
      failure_threshold     = 3
      success_threshold     = 1
    }
  }

  environment_variables = {
    PORT             = tostring(var.pi_port)
    E2B_API_KEY      = var.e2b_api_key
    DEEPSEEK_API_KEY = var.deepseek_api_key
    GITEA_BASE_URL   = var.gitea_base_url
    GITEA_TOKEN      = var.gitea_token
    E2B_API_URL      = var.e2b_api_url
    E2B_DOMAIN       = var.e2b_domain
    AGENT_TEMPLATE   = var.agent_template
    PI_MODEL         = var.pi_model
  }

  tags = {
    project     = var.project
    environment = var.environment
  }

  lifecycle {
    ignore_changes = [log_config]
  }
}

# HTTP 触发器：仅保留 FC 内网入口，供同 VPC 内的 qtcloud-work 访问
resource "alicloud_fcv3_trigger" "http" {
  function_name = alicloud_fcv3_function.this.function_name
  trigger_name  = "http"
  trigger_type  = "http"
  qualifier     = "LATEST"
  description   = "FC 内网访问入口（公网 URL 已关闭）"
  trigger_config = jsonencode({
    authType           = "anonymous"
    disableURLInternet = true
    methods            = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]
  })
}
