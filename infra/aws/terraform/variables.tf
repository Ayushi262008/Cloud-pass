variable "aws_region" {
  description = "AWS region for the CloudPass deployment"
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Prefix for created AWS resources"
  type        = string
  default     = "cloudpass"
}

variable "environment" {
  description = "Deployment environment (dev, staging, prod)"
  type        = string
  default     = "prod"
}

variable "vpc_cidr" {
  description = "CIDR block for the CloudPass VPC"
  type        = string
  default     = "10.20.0.0/16"
}

variable "instance_type" {
  description = "EC2 instance type for Auto Scaling app nodes"
  type        = string
  default     = "t3.small"
}

variable "min_capacity" {
  description = "Minimum number of instances in the Auto Scaling Group"
  type        = number
  default     = 2
}

variable "max_capacity" {
  description = "Maximum number of instances in the Auto Scaling Group"
  type        = number
  default     = 12
}

variable "desired_capacity" {
  description = "Initial desired instance count"
  type        = number
  default     = 2
}

variable "app_image_uri" {
  description = "Container image URI stored in ECR/GHCR"
  type        = string
  default     = "ghcr.io/your-org/cloud-bus-pass:1.0.0"
}

variable "app_secret_arn" {
  description = "AWS Secrets Manager ARN holding APP_SECRET"
  type        = string
  default     = ""
}
