data "aws_iam_policy_document" "assume_role" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "dlq" {
  statement {
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [var.dlq_arn]
  }
}

data "aws_iam_policy_document" "sqs_trigger" {
  count = var.enable_sqs_trigger ? 1 : 0

  statement {
    effect = "Allow"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
      "sqs:ChangeMessageVisibility"
    ]
    resources = [var.sqs_trigger_arn]
  }
}

data "aws_iam_policy_document" "stream_trigger" {
  count = var.enable_stream_trigger ? 1 : 0

  statement {
    effect = "Allow"
    actions = [
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ListStreams"
    ]
    resources = [var.stream_trigger_arn]
  }
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/aws/lambda/${var.function_name}"
  retention_in_days = 30
  tags              = var.tags
}

resource "aws_iam_role" "this" {
  name               = "${var.function_name}-role"
  assume_role_policy = data.aws_iam_policy_document.assume_role.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "basic" {
  role       = aws_iam_role.this.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "xray" {
  role       = aws_iam_role.this.name
  policy_arn = "arn:aws:iam::aws:policy/AWSXRayDaemonWriteAccess"
}

resource "aws_iam_role_policy" "custom" {
  count  = var.policy_json != null ? 1 : 0
  name   = "${var.function_name}-policy"
  role   = aws_iam_role.this.id
  policy = var.policy_json
}

resource "aws_iam_role_policy" "dlq" {
  name   = "${var.function_name}-dlq-policy"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.dlq.json
}

resource "aws_iam_role_policy" "sqs_trigger" {
  count  = var.enable_sqs_trigger ? 1 : 0
  name   = "${var.function_name}-sqs-trigger-policy"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.sqs_trigger[0].json
}

resource "aws_iam_role_policy" "stream_trigger" {
  count  = var.enable_stream_trigger ? 1 : 0
  name   = "${var.function_name}-stream-trigger-policy"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.stream_trigger[0].json
}

resource "aws_lambda_function" "this" {
  function_name    = var.function_name
  role             = aws_iam_role.this.arn
  filename         = var.filename
  source_code_hash = var.source_code_hash
  handler          = var.handler
  runtime          = var.runtime
  timeout          = var.timeout
  memory_size      = var.memory_size

  environment {
    variables = var.environment_variables
  }

  dead_letter_config {
    target_arn = var.dlq_arn
  }

  tracing_config {
    mode = "Active"
  }

  tags = var.tags

  depends_on = [
    aws_cloudwatch_log_group.this,
    aws_iam_role_policy_attachment.basic,
    aws_iam_role_policy.custom,
    aws_iam_role_policy.dlq,
    aws_iam_role_policy.sqs_trigger,
  ]
}

resource "aws_lambda_event_source_mapping" "sqs" {
  count = var.enable_sqs_trigger ? 1 : 0

  event_source_arn = var.sqs_trigger_arn
  function_name    = aws_lambda_function.this.arn
  batch_size       = var.sqs_batch_size

  # The handler reports which messages failed, so the others are not sent again.
  function_response_types = var.sqs_partial_batch_response ? ["ReportBatchItemFailures"] : null

  depends_on = [
    aws_iam_role_policy_attachment.basic,
    aws_iam_role_policy.custom,
    aws_iam_role_policy.sqs_trigger,
  ]
}

resource "aws_lambda_event_source_mapping" "stream" {
  count = var.enable_stream_trigger ? 1 : 0

  event_source_arn               = var.stream_trigger_arn
  function_name                  = aws_lambda_function.this.arn
  starting_position              = "TRIM_HORIZON"
  batch_size                     = 100
  bisect_batch_on_function_error = true
  maximum_retry_attempts         = 5

  dynamic "filter_criteria" {
    for_each = var.stream_filter_pattern != null ? [var.stream_filter_pattern] : []
    content {
      filter {
        pattern = filter_criteria.value
      }
    }
  }

  destination_config {
    on_failure {
      destination_arn = var.dlq_arn
    }
  }

  depends_on = [
    aws_iam_role_policy.custom,
    aws_iam_role_policy.dlq,
    aws_iam_role_policy.stream_trigger,
  ]
}

resource "aws_cloudwatch_event_rule" "schedule" {
  count               = var.schedule_expression != null ? 1 : 0
  name                = "${var.function_name}-schedule"
  schedule_expression = var.schedule_expression
  tags                = var.tags
}

resource "aws_cloudwatch_event_target" "schedule" {
  count     = var.schedule_expression != null ? 1 : 0
  rule      = aws_cloudwatch_event_rule.schedule[0].name
  target_id = var.function_name
  arn       = aws_lambda_function.this.arn
}

resource "aws_lambda_permission" "schedule" {
  count         = var.schedule_expression != null ? 1 : 0
  statement_id  = "AllowSchedule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.this.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.schedule[0].arn
}

resource "aws_cloudwatch_event_rule" "this" {
  count          = var.eventbridge_pattern != null ? 1 : 0
  name           = "${var.function_name}-trigger"
  event_bus_name = var.event_bus_name
  event_pattern  = var.eventbridge_pattern
  tags           = var.tags
}

resource "aws_cloudwatch_event_target" "this" {
  count          = var.eventbridge_pattern != null ? 1 : 0
  rule           = aws_cloudwatch_event_rule.this[0].name
  event_bus_name = var.event_bus_name
  target_id      = var.function_name
  arn            = aws_lambda_function.this.arn
}

resource "aws_lambda_permission" "eventbridge" {
  count         = var.eventbridge_pattern != null ? 1 : 0
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.this.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.this[0].arn
}
