# Dead Letter Queue
resource "aws_sqs_queue" "dlq" {
  name                       = "${var.name}-dlq"
  visibility_timeout_seconds = var.visibility_timeout_seconds
  message_retention_seconds  = var.dlq_retention_seconds
  kms_master_key_id          = var.kms_key_id

  tags = var.tags
}

# Main Queue
resource "aws_sqs_queue" "this" {
  name                       = var.name
  visibility_timeout_seconds = var.visibility_timeout_seconds
  message_retention_seconds  = var.message_retention_seconds
  receive_wait_time_seconds  = var.receive_wait_time_seconds
  kms_master_key_id          = var.kms_key_id

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = var.max_receive_count
  })

  tags = var.tags
}

# EventBridge rules use the DLQ for events they could not deliver to a target.
resource "aws_sqs_queue_policy" "dlq" {
  count     = var.eventbridge_rule_arn_pattern != null ? 1 : 0
  queue_url = aws_sqs_queue.dlq.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.dlq.arn
      Condition = {
        ArnLike = { "aws:SourceArn" = var.eventbridge_rule_arn_pattern }
      }
    }]
  })
}
