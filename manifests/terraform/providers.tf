# 凭证：本地走 ~/.aliyun/config.json + ALICLOUD_PROFILE；CI 经 ALICLOUD_ACCESS_KEY/SECRET 注入。
provider "alicloud" {
  region = var.region
}

# 远程状态：OSS（本机与 CI 共用，CI 必须持久化状态）。初始化时通过 -backend-config 指定：
#   terraform init \
#     -backend-config="bucket=quanttide-terraform-state" \
#     -backend-config="key=qtcloud-pi/terraform.tfstate" \
#     -backend-config="region=cn-hangzhou"
terraform {
  backend "oss" {}
}
