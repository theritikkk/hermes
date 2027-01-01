# The transactional outbox. The event store writes each event with outboxStatus
# PENDING, in the same transaction as the stream's version check. This pipe reads
# the table's stream and queues those rows for outbox-publisher, so an event that
# was stored is always published.
variable "name" {
  type = string
}

variable "stream_arn" {
  type        = string
  description = "ARN of the event store table's stream"
}

variable "queue_arn" {
  type        = string
  description = "ARN of the outbox queue"
}

variable "dlq_arn" {
  type        = string
  description = "ARN of the queue for batches that could not be sent to the outbox queue"
}

variable "kms_key_arn" {
  type        = string
  description = "ARN of the key that encrypts the table and the queues"
}

variable "tags" {
  type    = map(string)
  default = {}
}

data "aws_caller_identity" "current" {}

resource "aws_iam_role" "this" {
  name = "${var.name}-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "pipes.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "this" {
  name = "${var.name}-policy"
  role = aws_iam_role.this.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "dynamodb:DescribeStream",
          "dynamodb:GetRecords",
          "dynamodb:GetShardIterator",
          "dynamodb:ListStreams"
        ]
        Resource = var.stream_arn
      },
      {
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = [var.queue_arn, var.dlq_arn]
      },
      {
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = var.kms_key_arn
      }
    ]
  })
}

resource "aws_pipes_pipe" "this" {
  name     = var.name
  role_arn = aws_iam_role.this.arn
  source   = var.stream_arn
  target   = var.queue_arn

  source_parameters {
    filter_criteria {
      filter {
        pattern = jsonencode({
          eventName = ["INSERT"]
          dynamodb = {
            NewImage = {
              itemType     = { S = ["EVENT"] }
              outboxStatus = { S = ["PENDING"] }
            }
          }
        })
      }
    }

    dynamodb_stream_parameters {
      starting_position      = "TRIM_HORIZON"
      batch_size             = 10
      maximum_retry_attempts = 10

      dead_letter_config {
        arn = var.dlq_arn
      }
    }
  }

  tags = var.tags

  depends_on = [aws_iam_role_policy.this]
}

output "arn" { value = aws_pipes_pipe.this.arn }
