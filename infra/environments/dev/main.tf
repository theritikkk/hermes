terraform {
  required_version = ">= 1.8.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 5.0" }
  }
}

provider "aws" { region = var.aws_region }

# CloudFront reads its WAF rules from us-east-1 only.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

variable "aws_region" {
  type    = string
  default = "ap-south-1"
}
variable "project" {
  type    = string
  default = "hermes"
}
variable "environment" {
  type    = string
  default = "dev"
}
variable "image_tag" {
  type    = string
  default = "latest"
}
variable "enable_jwt_authorizer" {
  type        = bool
  default     = true
  description = "Whether API Gateway checks the Cognito token. The Lambdas reject requests without one either way"
}
variable "enable_opensearch" {
  type        = bool
  default     = false
  description = "Whether to create the OpenSearch domain and its projection. The domain is billed by the hour"
}
variable "enable_waf" {
  type        = bool
  default     = false
  description = "Whether to put AWS WAF in front of the pages and the API. Its monthly charge is the largest fixed cost, so it is off while users are invited. Turn it on before public sign-up"
}
variable "alert_email" {
  type        = string
  default     = ""
  description = "Address for alarms and spending alerts. Keep it in terraform.tfvars, which git ignores"
}
variable "monthly_budget_usd" {
  type        = number
  default     = 10
  description = "Monthly AWS spending that triggers the alert mails"
}
variable "daily_upload_limit" {
  type        = number
  default     = 20
  description = "Files one user may upload per UTC day"
}
variable "max_document_pages" {
  type        = number
  default     = 20
  description = "Longest PDF that is processed. Textract charges per page"
}
variable "max_expense_pages" {
  type        = number
  default     = 5
  description = "Longest scanned invoice or receipt whose fields are read. PDFs that contain their text are free and have no such limit"
}
variable "document_reader" {
  type        = string
  default     = "textract"
  description = "What reads scans and photos: textract, or bedrock for a model. A PDF that contains its text needs neither"
  validation {
    condition     = contains(["textract", "bedrock"], var.document_reader)
    error_message = "document_reader must be textract or bedrock."
  }
}
variable "bedrock_model_id" {
  type        = string
  default     = "global.amazon.nova-2-lite-v1:0"
  description = "Model or inference profile for document_reader = bedrock. A global profile can process documents outside of aws_region"
}

locals {
  prefix = "${var.project}-${var.environment}"
  tags = {
    Project     = var.project
    Environment = var.environment
    ManagedBy   = "terraform"
  }

  # Every domain event reaches the bus through the outbox.
  event_sources = ["hermes.outbox-publisher", "hermes.outbox-republisher"]

  execution_event_types = [
    "WorkflowExecutionStarted",
    "StepCompleted",
    "StepFailed",
    "WorkflowExecutionCompleted",
    "WorkflowExecutionFailed",
    "CompensationTriggered",
    "CompensationCompleted",
    "RetryScheduled",
    "SnapshotCreated",
    "WebhookDelivered",
    "NotificationSent",
    "ExecutionCancelled",
    "ExecutionTimedOut",
    "ExecutionRetried",
    "DocumentReviewed",
    "DeliveryRequested",
    "DeliveryRecorded"
  ]

  reader_environment = {
    DOCUMENT_READER  = var.document_reader
    BEDROCK_MODEL_ID = var.bedrock_model_id
  }
  # An inference profile needs access to itself and to the model in every region it uses.
  reader_statements = var.document_reader != "bedrock" ? [] : [
    {
      Effect = "Allow"
      Action = "bedrock:InvokeModel"
      Resource = [
        "arn:aws:bedrock:*::foundation-model/${replace(var.bedrock_model_id, "/^(global|apac|us|eu|jp|in)\\./", "")}",
        "arn:aws:bedrock:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:inference-profile/${var.bedrock_model_id}"
      ]
    }
  ]

  # Shared by the step workers: read the file, keep the output, record the step.
  activity_worker_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:Query"]
        Resource = module.event_store.table_arn
      },
      {
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = ["${module.raw_bucket.bucket_arn}/*", "${module.artifact_bucket.bucket_arn}/*"]
      },
      {
        # Without this, S3 answers "access denied" for a file that does not exist.
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = [module.raw_bucket.bucket_arn, module.artifact_bucket.bucket_arn]
      },
      {
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${module.artifact_bucket.bucket_arn}/artifacts/*"
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

# KMS Key 
module "kms" {
  source      = "../../modules/kms-key"
  description = "Hermes ${var.environment} encryption key"
  alias       = "${local.prefix}/main"
  tags        = local.tags
}

# Event Store 
module "event_store" {
  source      = "../../modules/dynamodb-table"
  name        = "${local.prefix}-event-store"
  hash_key    = "PK"
  range_key   = "SK"
  kms_key_arn = module.kms.key_arn
  environment = var.environment
  data_class  = "EventStore"

  gsi = [{
    name            = "GSI1"
    hash_key        = "GSI1PK"
    range_key       = "GSI1SK"
    projection_type = "ALL"
    }, {
    name            = "GSI2"
    hash_key        = "GSI2PK"
    range_key       = "GSI2SK"
    projection_type = "ALL"
  }]
  tags = local.tags
}

# CQRS Read Models 
module "execution_read_model" {
  source      = "../../modules/dynamodb-table"
  name        = "${local.prefix}-execution-read-model"
  hash_key    = "PK"
  range_key   = "SK"
  kms_key_arn = module.kms.key_arn
  environment = var.environment

  # Newest first, for GET /executions. Only executions have startedAt.
  gsi = [{
    name            = "ByStartedAt"
    hash_key        = "PK"
    range_key       = "startedAt"
    projection_type = "ALL"
  }]
  tags = local.tags
}

module "workflow_read_model" {
  source      = "../../modules/dynamodb-table"
  name        = "${local.prefix}-workflow-read-model"
  hash_key    = "PK"
  range_key   = "SK"
  kms_key_arn = module.kms.key_arn
  environment = var.environment
  tags        = local.tags
}

module "asset_read_model" {
  source      = "../../modules/dynamodb-table"
  name        = "${local.prefix}-asset-read-model"
  hash_key    = "PK"
  range_key   = "SK"
  kms_key_arn = module.kms.key_arn
  environment = var.environment
  tags        = local.tags
}

module "tenant_read_model" {
  source      = "../../modules/dynamodb-table"
  name        = "${local.prefix}-tenant-read-model"
  hash_key    = "PK"
  range_key   = "SK"
  kms_key_arn = module.kms.key_arn
  environment = var.environment
  tags        = local.tags
}

module "metrics_read_model" {
  source      = "../../modules/dynamodb-table"
  name        = "${local.prefix}-metrics-read-model"
  hash_key    = "PK"
  range_key   = "SK"
  kms_key_arn = module.kms.key_arn
  environment = var.environment
  tags        = local.tags
}

module "audit_read_model" {
  source      = "../../modules/dynamodb-table"
  name        = "${local.prefix}-audit-read-model"
  hash_key    = "PK"
  range_key   = "SK"
  kms_key_arn = module.kms.key_arn
  environment = var.environment
  tags        = local.tags
}


# EventBridge 
module "event_bus" {
  source = "../../modules/eventbridge"
  name   = "${local.prefix}-events"
}

# Outbox SQS Queue 
module "outbox_queue" {
  source                     = "../../modules/sqs-queue"
  name                       = "${local.prefix}-outbox"
  visibility_timeout_seconds = 180 # six times the publisher's timeout
  message_retention_seconds  = 86400
  receive_wait_time_seconds  = 20
  max_receive_count          = 5
  dlq_retention_seconds      = 1209600
  kms_key_id                 = module.kms.key_id
  tags                       = local.tags

  eventbridge_rule_arn_pattern = "arn:aws:events:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:rule/${module.event_bus.bus_name}/*"
}

module "outbox_pipe" {
  source      = "../../modules/outbox-pipe"
  name        = "${local.prefix}-outbox"
  stream_arn  = module.event_store.stream_arn
  queue_arn   = module.outbox_queue.queue_arn
  dlq_arn     = module.outbox_queue.dlq_arn
  kms_key_arn = module.kms.key_arn
  tags        = local.tags
}

# S3 Raw Asset Bucket 
module "raw_bucket" {
  source         = "../../modules/s3-bucket"
  name           = "${local.prefix}-raw-${data.aws_caller_identity.current.account_id}"
  upload_origins = [module.web_app.url]
  tags           = local.tags
}

# What the steps write, such as the extracted text. saga-compensator deletes it
# again when an execution fails.
module "artifact_bucket" {
  source = "../../modules/s3-bucket"
  name   = "${local.prefix}-artifacts-${data.aws_caller_identity.current.account_id}"
  tags   = local.tags
}

# SNS Ops Alerts 
module "ops_alerts" {
  source       = "../../modules/sns-topic"
  name         = "${local.prefix}-ops-alerts"
  display_name = "Hermes ${var.environment} Ops Alerts"
  tags         = local.tags
}

# CloudWatch Alarms 
module "alarms" {
  source        = "../../modules/cloudwatch-alarms"
  prefix        = local.prefix
  sns_topic_arn = module.ops_alerts.arn

  dlq_alarms = {
    outbox = { queue_name = module.outbox_queue.dlq_name }
  }
  outbox_queue_name = module.outbox_queue.queue_name

  dynamodb_table_names = {
    event_store          = module.event_store.table_name
    execution_read_model = module.execution_read_model.table_name
  }

  tags = local.tags
}

# Spending alerts. AWS Budgets reports costs a few hours late, so this warns, it
# does not stop anything.
resource "aws_budgets_budget" "monthly" {
  count = var.alert_email != "" ? 1 : 0

  name         = "${local.prefix}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Count usage that AWS credits pay for. Otherwise the budget stays at zero until
  # the credits have run out.
  cost_types {
    include_credit = false
    include_refund = false
  }

  dynamic "notification" {
    for_each = {
      half     = { threshold = 50, type = "ACTUAL" }
      most     = { threshold = 80, type = "ACTUAL" }
      forecast = { threshold = 100, type = "FORECASTED" }
    }
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value.threshold
      threshold_type             = "PERCENTAGE"
      notification_type          = notification.value.type
      subscriber_email_addresses = [var.alert_email]
    }
  }
}

resource "aws_sns_topic_subscription" "ops_email" {
  count     = var.alert_email != "" ? 1 : 0
  topic_arn = module.ops_alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_dashboard" "observability" {
  dashboard_name = "${local.prefix}-observability-dashboard"

  dashboard_body = jsonencode({
    widgets = [
      {
        type   = "metric"
        x      = 0
        y      = 0
        width  = 12
        height = 6
        properties = {
          metrics = [
            ["AWS/ApiGateway", "4xx", "ApiId", module.http_api.api_id, { stat = "Sum", label = "4xx Errors" }],
            ["AWS/ApiGateway", "5xx", "ApiId", module.http_api.api_id, { stat = "Sum", label = "5xx Errors" }],
            ["AWS/ApiGateway", "Count", "ApiId", module.http_api.api_id, { stat = "Sum", label = "Total Requests" }]
          ]
          period = 300
          region = data.aws_region.current.name
          title  = "HTTP API Request & Error Volume"
          view   = "timeSeries"
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 0
        width  = 12
        height = 6
        properties = {
          metrics = [
            ["AWS/ApiGateway", "Latency", "ApiId", module.http_api.api_id, { stat = "Average", label = "Avg Latency (ms)" }],
            ["AWS/ApiGateway", "IntegrationLatency", "ApiId", module.http_api.api_id, { stat = "Average", label = "Avg Integration Latency (ms)" }]
          ]
          period = 300
          region = data.aws_region.current.name
          title  = "HTTP API Gateway Latency"
          view   = "timeSeries"
        }
      },
      {
        type   = "metric"
        x      = 0
        y      = 6
        width  = 12
        height = 6
        properties = {
          metrics = [
            ["AWS/States", "ExecutionsStarted", "StateMachineArn", module.workflow_registry.workflow_arns["document-pipeline-v1"], { stat = "Sum", label = "Started" }],
            ["AWS/States", "ExecutionsSucceeded", "StateMachineArn", module.workflow_registry.workflow_arns["document-pipeline-v1"], { stat = "Sum", label = "Succeeded" }],
            ["AWS/States", "ExecutionsFailed", "StateMachineArn", module.workflow_registry.workflow_arns["document-pipeline-v1"], { stat = "Sum", label = "Failed" }]
          ]
          period = 300
          region = data.aws_region.current.name
          title  = "Step Functions Workflow Executions"
          view   = "timeSeries"
        }
      },
      {
        type   = "metric"
        x      = 12
        y      = 6
        width  = 12
        height = 6
        properties = {
          metrics = [
            ["Hermes/Operations", "DLQMessageCount", "queue", module.outbox_queue.dlq_name, { stat = "Sum", label = "DLQ Poison Messages" }],
            ["Hermes/Outbox", "RepublishedEventCount", { stat = "Sum", label = "Stale Outbox Republished" }],
            ["Hermes/Usage", "UsageEventProcessed", { stat = "Sum", label = "Usage Events Processed" }],
            ["Hermes/OpenSearch", "DocumentsIndexed", { stat = "Sum", label = "OpenSearch Indexed" }],
            ["Hermes/Webhooks", "WebhookDelivered", { stat = "Sum", label = "Webhooks Delivered" }],
            ["Hermes/Saga", "SagaStepCompensated", { stat = "Sum", label = "Steps Rolled Back" }]
          ]
          period = 300
          region = data.aws_region.current.name
          title  = "Hermes Custom EMF Operational Metrics"
          view   = "timeSeries"
        }
      }
    ]
  })
}

# Outputs 
output "event_store_table" { value = module.event_store.table_name }
output "event_store_stream_arn" { value = module.event_store.stream_arn }
output "execution_read_model_table" { value = module.execution_read_model.table_name }
output "event_bus_name" { value = module.event_bus.bus_name }
output "raw_bucket_name" { value = module.raw_bucket.bucket_name }
output "outbox_queue_url" { value = module.outbox_queue.queue_url }
output "outbox_dlq_url" { value = module.outbox_queue.dlq_url }
output "kms_key_arn" { value = module.kms.key_arn }

# Cognito User Pool 
module "cognito" {
  source            = "../../modules/cognito-user-pool"
  name              = "${local.prefix}-users"
  mfa_configuration = "OFF" # dev only; staging/prod should be OPTIONAL
  tags              = local.tags
}

# Lambda Workers 
# Placeholder zip (replaced by deploy-lambdas.sh on first deploy)
locals {
  placeholder_zip = "${path.module}/placeholder.zip"
}

module "outbox_publisher_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-outbox-publisher"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  enable_sqs_trigger = true
  sqs_trigger_arn    = module.outbox_queue.queue_arn
  sqs_batch_size     = 10

  sqs_partial_batch_response = true

  environment_variables = {
    EVENT_STORE_TABLE = module.event_store.table_name
    EVENT_BUS_NAME    = module.event_bus.bus_name
    SERVICE_NAME      = "outbox-publisher"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "dynamodb:UpdateItem"
        Resource = module.event_store.table_arn
      },
      {
        Effect   = "Allow"
        Action   = "events:PutEvents"
        Resource = module.event_bus.bus_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

module "execution_projection_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-execution-projection"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn # reuse outbox DLQ for all workers in dev

  eventbridge_pattern = jsonencode({
    source        = local.event_sources
    "detail-type" = concat(["AssetRegistered"], local.execution_event_types)
  })
  event_bus_name = module.event_bus.bus_name

  environment_variables = {
    EXECUTION_READ_MODEL_TABLE = module.execution_read_model.table_name
    WORKFLOW_READ_MODEL_TABLE  = module.workflow_read_model.table_name
    ASSET_READ_MODEL_TABLE     = module.asset_read_model.table_name
    TENANT_READ_MODEL_TABLE    = module.tenant_read_model.table_name
    METRICS_READ_MODEL_TABLE   = module.metrics_read_model.table_name
    AUDIT_READ_MODEL_TABLE     = module.audit_read_model.table_name
    SERVICE_NAME               = "execution-projection"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["dynamodb:UpdateItem", "dynamodb:PutItem"]
        Resource = [
          module.execution_read_model.table_arn,
          module.workflow_read_model.table_arn,
          module.asset_read_model.table_arn,
          module.tenant_read_model.table_arn,
          module.metrics_read_model.table_arn,
          module.audit_read_model.table_arn
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

module "snapshot_trigger_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-snapshot-trigger"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 60
  memory_size   = 512
  dlq_arn       = module.outbox_queue.dlq_arn

  enable_stream_trigger = true
  stream_trigger_arn    = module.event_store.stream_arn
  stream_filter_pattern = jsonencode({
    eventName = ["INSERT"]
    dynamodb = {
      NewImage = {
        itemType      = { S = ["EVENT"] }
        aggregateType = { S = ["WorkflowExecution"] }
      }
    }
  })

  environment_variables = {
    EVENT_STORE_TABLE  = module.event_store.table_name
    SNAPSHOT_THRESHOLD = "50"
    SERVICE_NAME       = "snapshot-trigger"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:GetItem", "dynamodb:PutItem"]
        Resource = module.event_store.table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

module "dlq_handler_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-dlq-handler"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 128
  dlq_arn       = module.outbox_queue.dlq_arn # DLQ handler has no DLQ of its own (it consumes DLQs)

  enable_sqs_trigger = true
  sqs_trigger_arn    = module.outbox_queue.dlq_arn
  sqs_batch_size     = 1

  environment_variables = {
    DLQ_NAME          = module.outbox_queue.dlq_name
    EVENT_STORE_TABLE = module.event_store.table_name
    SERVICE_NAME      = "dlq-handler"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = module.outbox_queue.dlq_arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = module.event_store.table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Activity workers (validate / ocr / classify / extract)
# Step Functions Task states invoke them directly. Each one calls runActivity()
# (shared/activity-runner), which writes StepCompleted or StepFailed to the event
# store. The outbox publishes those events, so the workers never use EventBridge.
module "validate_worker_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-validate-worker"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 512
  dlq_arn       = module.outbox_queue.dlq_arn
  environment_variables = {
    EVENT_STORE_TABLE  = module.event_store.table_name
    RAW_BUCKET         = module.raw_bucket.bucket_name
    MAX_DOCUMENT_PAGES = tostring(var.max_document_pages)
    SERVICE_NAME       = "validate-worker"
  }
  policy_json = local.activity_worker_policy
  tags        = local.tags
}

module "ocr_worker_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-ocr-worker"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 180 # waits for Textract to finish a PDF
  memory_size   = 512
  dlq_arn       = module.outbox_queue.dlq_arn
  environment_variables = merge(local.reader_environment, {
    EVENT_STORE_TABLE = module.event_store.table_name
    RAW_BUCKET        = module.raw_bucket.bucket_name
    ARTIFACT_BUCKET   = module.artifact_bucket.bucket_name
    SERVICE_NAME      = "ocr-worker"
  })
  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = concat(jsondecode(local.activity_worker_policy).Statement, local.reader_statements, [
      {
        # Textract has no resource-level permissions.
        Effect = "Allow"
        Action = [
          "textract:DetectDocumentText",
          "textract:StartDocumentTextDetection",
          "textract:GetDocumentTextDetection"
        ]
        Resource = "*"
      }
    ])
  })
  tags = local.tags
}

module "classify_worker_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-classify-worker"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn
  environment_variables = {
    EVENT_STORE_TABLE = module.event_store.table_name
    ARTIFACT_BUCKET   = module.artifact_bucket.bucket_name
    SERVICE_NAME      = "classify-worker"
  }
  policy_json = local.activity_worker_policy
  tags        = local.tags
}

module "extract_worker_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-extract-worker"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 180 # waits for Textract to finish a PDF
  memory_size   = 512
  dlq_arn       = module.outbox_queue.dlq_arn
  environment_variables = merge(local.reader_environment, {
    EVENT_STORE_TABLE = module.event_store.table_name
    RAW_BUCKET        = module.raw_bucket.bucket_name
    ARTIFACT_BUCKET   = module.artifact_bucket.bucket_name
    MAX_EXPENSE_PAGES = tostring(var.max_expense_pages)
    SERVICE_NAME      = "extract-worker"
  })
  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = concat(jsondecode(local.activity_worker_policy).Statement, local.reader_statements, [
      {
        # Textract has no resource-level permissions.
        Effect = "Allow"
        Action = [
          "textract:AnalyzeExpense",
          "textract:StartExpenseAnalysis",
          "textract:GetExpenseAnalysis"
        ]
        Resource = "*"
      }
    ])
  })
  tags = local.tags
}

# Rolls back a failed execution (ADR-019). Step Functions calls it when a step has
# used up its retries, then EventBridge once per CompensationTriggered event.
module "saga_compensator_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-saga-compensator"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 60
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  eventbridge_pattern = jsonencode({
    source        = local.event_sources
    "detail-type" = ["CompensationTriggered"]
  })
  event_bus_name = module.event_bus.bus_name

  environment_variables = {
    EVENT_STORE_TABLE = module.event_store.table_name
    ARTIFACT_BUCKET   = module.artifact_bucket.bucket_name
    SERVICE_NAME      = "saga-compensator"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:Query"]
        Resource = module.event_store.table_arn
      },
      {
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = module.artifact_bucket.bucket_arn
        Condition = { StringLike = { "s3:prefix" = "artifacts/*" } }
      },
      {
        Effect   = "Allow"
        Action   = "s3:DeleteObject"
        Resource = "${module.artifact_bucket.bucket_arn}/artifacts/*"
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Phase 1 Core: Step Functions execution role 
# The role the *state machine itself* assumes to invoke the worker Lambdas
# above (distinct from the eventbridge-sfn-role below, which is what
# EventBridge assumes to call states:StartExecution).
module "sfn_exec_role" {
  source = "../../modules/sfn-exec-role"
  name   = "hermes-${var.environment}-sfn-role"
  lambda_arns = [
    module.validate_worker_lambda.function_arn,
    module.ocr_worker_lambda.function_arn,
    module.classify_worker_lambda.function_arn,
    module.extract_worker_lambda.function_arn,
    module.saga_compensator_lambda.function_arn,
  ]
  tags = local.tags
}

# Phase 1 Core: command-api / query-api 
module "command_api_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-command-api"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  # No states:StartExecution here on purpose. Commands only append to the event
  # store. The outbox publishes WorkflowExecutionStarted and EventBridge starts the
  # state machine (module.eventbridge_sfn_target). The queue and the bus are only
  # for POST /dlq/{messageId}/redrive.
  environment_variables = {
    EVENT_STORE_TABLE  = module.event_store.table_name
    RAW_BUCKET         = module.raw_bucket.bucket_name
    ARTIFACT_BUCKET    = module.artifact_bucket.bucket_name
    DAILY_UPLOAD_LIMIT = tostring(var.daily_upload_limit)
    DLQ_NAME           = module.outbox_queue.dlq_name
    OUTBOX_QUEUE_URL   = module.outbox_queue.queue_url
    EVENT_BUS_NAME     = module.event_bus.bus_name
    SERVICE_NAME       = "command-api"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:Query"]
        Resource = module.event_store.table_arn
      },
      {
        # A presigned upload acts with the permissions of the function that signed it.
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "${module.raw_bucket.bucket_arn}/uploads/*"
      },
      {
        # A replay copies the files of the steps that it does not run again.
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject"]
        Resource = "${module.artifact_bucket.bucket_arn}/artifacts/*"
      },
      {
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = module.artifact_bucket.bucket_arn
        Condition = { StringLike = { "s3:prefix" = "artifacts/*" } }
      },
      {
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = module.outbox_queue.queue_arn
      },
      {
        Effect   = "Allow"
        Action   = "events:PutEvents"
        Resource = module.event_bus.bus_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

module "query_api_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-query-api"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  environment_variables = {
    EXECUTION_READ_MODEL_TABLE = module.execution_read_model.table_name
    WORKFLOW_READ_MODEL_TABLE  = module.workflow_read_model.table_name
    ASSET_READ_MODEL_TABLE     = module.asset_read_model.table_name
    TENANT_READ_MODEL_TABLE    = module.tenant_read_model.table_name
    METRICS_READ_MODEL_TABLE   = module.metrics_read_model.table_name
    AUDIT_READ_MODEL_TABLE     = module.audit_read_model.table_name
    ARTIFACT_BUCKET            = module.artifact_bucket.bucket_name
    SERVICE_NAME               = "query-api"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["dynamodb:GetItem", "dynamodb:Query"]
        Resource = [
          module.execution_read_model.table_arn,
          module.workflow_read_model.table_arn,
          module.asset_read_model.table_arn,
          module.tenant_read_model.table_arn,
          module.metrics_read_model.table_arn,
          module.audit_read_model.table_arn,
          "${module.execution_read_model.table_arn}/index/*"
        ]
      },
      {
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "${module.artifact_bucket.bucket_arn}/artifacts/*"
      },
      {
        # Without this, S3 answers "access denied" for a file that does not exist.
        Effect   = "Allow"
        Action   = "s3:ListBucket"
        Resource = module.artifact_bucket.bucket_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Phase 1 Core: HTTP API Gateway 
# Every route needs a Cognito ID token. Its custom:tenantId claim decides whose
# data the caller sees.
module "http_api" {
  source                = "../../modules/http-api"
  name                  = "${local.prefix}-api"
  enable_jwt_authorizer = var.enable_jwt_authorizer
  cognito_issuer_url    = module.cognito.issuer_url
  cognito_client_ids    = [module.cognito.client_id]

  routes = {
    "POST /uploads"                 = module.command_api_lambda.function_arn
    "POST /assets"                  = module.command_api_lambda.function_arn
    "POST /step-results"            = module.command_api_lambda.function_arn
    "GET /executions"               = module.query_api_lambda.function_arn
    "GET /executions/{executionId}" = module.query_api_lambda.function_arn

    "GET /executions/{executionId}/text"    = module.query_api_lambda.function_arn
    "POST /executions/{executionId}/replay" = module.command_api_lambda.function_arn

    "POST /executions/{executionId}/review"     = module.command_api_lambda.function_arn
    "POST /executions/{executionId}/deliveries" = module.command_api_lambda.function_arn

    # Only for users in the Admin group
    "GET /dlq"                      = module.command_api_lambda.function_arn
    "POST /dlq/{messageId}/redrive" = module.command_api_lambda.function_arn
    "DELETE /dlq/{messageId}"       = module.command_api_lambda.function_arn

    "GET /assets/{assetId}"           = module.query_api_lambda.function_arn
    "GET /workflows/{workflowName}"   = module.query_api_lambda.function_arn
    "GET /tenants/{tenantId}"         = module.query_api_lambda.function_arn
    "GET /tenants/{tenantId}/metrics" = module.query_api_lambda.function_arn
    "GET /tenants/{tenantId}/audit"   = module.query_api_lambda.function_arn
  }

  tags = local.tags
}

# Phase 1 Core: EventBridge  Step Functions (native target) 
# This rule is the only thing that starts a workflow. command-api stores
# WorkflowExecutionStarted, the outbox publishes it, and EventBridge starts the
# state machine. If the event is delivered twice, a second state machine starts,
# and runActivity() returns the recorded output of every step already done.
module "eventbridge_sfn_role" {
  source = "../../modules/eventbridge-sfn-role"
  name   = "${local.prefix}-eventbridge-sfn-role"
  state_machine_arns = [
    module.workflow_registry.workflow_arns["document-pipeline-v1"]
  ]
}

module "eventbridge_sfn_target" {
  source            = "../../modules/eventbridge-sfn-target"
  rule_name         = "${local.prefix}-workflow-execution-started"
  event_bus_name    = module.event_bus.bus_name
  source_filter     = local.event_sources
  detail_type       = "WorkflowExecutionStarted"
  state_machine_arn = module.workflow_registry.workflow_arns["document-pipeline-v1"]
  role_arn          = module.eventbridge_sfn_role.role_arn
  dlq_arn           = module.outbox_queue.dlq_arn
}

# Replay Checkpoints S3 Bucket 
module "replay_checkpoints_bucket" {
  source = "../../modules/s3-bucket"
  name   = "${local.prefix}-replay-checkpoints-${data.aws_caller_identity.current.account_id}"
}

# Phase 2: RDS PostgreSQL Configuration Database 
# module "postgres" {
# source               = "../../modules/rds-postgres"
# identifier           = "${local.prefix}-postgres"
# allocated_storage    = 20
# db_name              = "hermes_admin"
# username             = "hermes_admin"
# kms_key_arn          = module.kms.key_arn
# tags                 = local.tags
# }

# Phase 2: OpenSearch Search Index 
module "opensearch" {
  count       = var.enable_opensearch ? 1 : 0
  source      = "../../modules/opensearch"
  domain_name = "${local.prefix}-search"
  kms_key_arn = module.kms.key_arn
  tags        = local.tags
}

# Phase 2: OpenSearch Projection Lambda 
module "opensearch_projection_lambda" {
  count         = var.enable_opensearch ? 1 : 0
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-opensearch-projection"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  eventbridge_pattern = jsonencode({
    source        = local.event_sources
    "detail-type" = local.execution_event_types
  })
  event_bus_name = module.event_bus.bus_name

  environment_variables = {
    OPENSEARCH_ENDPOINT = module.opensearch[0].domain_endpoint
    SERVICE_NAME        = "opensearch-projection"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["es:ESHttpPost", "es:ESHttpPut"]
        Resource = "${module.opensearch[0].domain_arn}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Phase 2: Tenant Usage Projection Lambda 
module "usage_projection_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-usage-projection"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  eventbridge_pattern = jsonencode({
    source        = local.event_sources
    "detail-type" = local.execution_event_types
  })
  event_bus_name = module.event_bus.bus_name

  environment_variables = {
    EXECUTION_READ_MODEL_TABLE = module.execution_read_model.table_name
    SERVICE_NAME               = "usage-projection"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = module.execution_read_model.table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Phase 3: Webhook Dispatcher Lambda 
module "webhook_dispatcher_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-webhook-dispatcher"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 30
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  eventbridge_pattern = jsonencode({
    source = local.event_sources
    "detail-type" = [
      "WorkflowExecutionCompleted",
      "WorkflowExecutionFailed",
      "DocumentReviewed"
    ]
  })
  event_bus_name = module.event_bus.bus_name

  environment_variables = {
    ENVIRONMENT  = var.environment
    SERVICE_NAME = "webhook-dispatcher"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter"]
        Resource = "arn:aws:ssm:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:parameter/hermes/${var.environment}/tenants/*"
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Adds approved invoices to the tenant's Google Sheet. Does nothing for a tenant
# without one: the two SSM parameters are set by hand (RUNBOOK.md).
module "sheets_connector_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-sheets-connector"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 60
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  eventbridge_pattern = jsonencode({
    source        = local.event_sources
    "detail-type" = ["DeliveryRequested"]
  })
  event_bus_name = module.event_bus.bus_name

  environment_variables = {
    ENVIRONMENT       = var.environment
    EVENT_STORE_TABLE = module.event_store.table_name
    SERVICE_NAME      = "sheets-connector"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = "ssm:GetParameter"
        Resource = [
          "arn:aws:ssm:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:parameter/hermes/${var.environment}/googleServiceAccount",
          "arn:aws:ssm:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:parameter/hermes/${var.environment}/tenants/*"
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:Query"]
        Resource = module.event_store.table_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Phase 3: Outbox Periodic Republisher Lambda 
module "outbox_republisher_lambda" {
  source        = "../../modules/lambda-function"
  function_name = "${local.prefix}-outbox-republisher"
  filename      = local.placeholder_zip
  handler       = "handler.handler"
  runtime       = "nodejs22.x"
  timeout       = 60
  memory_size   = 256
  dlq_arn       = module.outbox_queue.dlq_arn

  # Publishes what the pipe or outbox-publisher missed.
  schedule_expression = "rate(5 minutes)"

  environment_variables = {
    EVENT_STORE_TABLE       = module.event_store.table_name
    EVENT_BUS_NAME          = module.event_bus.bus_name
    STALE_THRESHOLD_MINUTES = "5"
    SERVICE_NAME            = "outbox-republisher"
  }

  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Scan", "dynamodb:UpdateItem"]
        Resource = module.event_store.table_arn
      },
      {
        Effect   = "Allow"
        Action   = "events:PutEvents"
        Resource = module.event_bus.bus_arn
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = module.kms.key_arn
      }
    ]
  })

  tags = local.tags
}

# Phase 4: Step Functions Workflow Registry Module 
# Only document-pipeline-v1 has all its workers. document-pipeline-v2,
# approval-flow-v1 and batch-etl-v1 name workers that do not exist yet
# (ner/embed/index/etc.), so those state machines deploy but cannot run.
module "workflow_registry" {
  source         = "../../modules/workflow-registry"
  environment    = var.environment
  role_arn       = module.sfn_exec_role.role_arn
  aws_region     = data.aws_region.current.name
  aws_account_id = data.aws_caller_identity.current.account_id
  worker_arns = {
    validate = module.validate_worker_lambda.function_arn
    ocr      = module.ocr_worker_lambda.function_arn
    classify = module.classify_worker_lambda.function_arn
    extract  = module.extract_worker_lambda.function_arn

    compensator = module.saga_compensator_lambda.function_arn
  }
}

# Pages for the people who use Hermes, and the public address of the API
module "web_app" {
  source    = "../../modules/web-app"
  providers = { aws = aws, aws.us_east_1 = aws.us_east_1 }

  name           = "${local.prefix}-web"
  bucket_name    = "${local.prefix}-web-${data.aws_caller_identity.current.account_id}"
  source_dir     = "${path.module}/../../../web/app"
  api_invoke_url = module.http_api.invoke_url
  enable_waf     = var.enable_waf

  client_config = {
    apiUrl          = "/api"
    cognitoUrl      = "https://cognito-idp.${data.aws_region.current.name}.amazonaws.com/"
    cognitoClientId = module.cognito.client_id
  }
  connect_origins = [
    "https://cognito-idp.${data.aws_region.current.name}.amazonaws.com",
    "https://${module.raw_bucket.bucket_name}.s3.${data.aws_region.current.name}.amazonaws.com"
  ]

  tags = local.tags
}

# Additional Outputs 
output "cognito_user_pool_id" { value = module.cognito.user_pool_id }
output "cognito_client_id" { value = module.cognito.client_id }
output "cognito_issuer_url" { value = module.cognito.issuer_url }
output "replay_checkpoints_bucket" { value = module.replay_checkpoints_bucket.bucket_name }
# output "postgres_endpoint"         { value = module.postgres.endpoint }
output "opensearch_endpoint" { value = one(module.opensearch[*].domain_endpoint) }
output "web_url" { value = module.web_app.url }
output "artifact_bucket_name" { value = module.artifact_bucket.bucket_name }
output "workflow_arns" { value = module.workflow_registry.workflow_arns }
output "api_invoke_url" { value = module.http_api.invoke_url }
output "command_api_function_name" { value = module.command_api_lambda.function_name }
output "query_api_function_name" { value = module.query_api_lambda.function_name }
output "validate_worker_function_name" { value = module.validate_worker_lambda.function_name }
output "ocr_worker_function_name" { value = module.ocr_worker_lambda.function_name }
output "classify_worker_function_name" { value = module.classify_worker_lambda.function_name }
output "extract_worker_function_name" { value = module.extract_worker_lambda.function_name }

