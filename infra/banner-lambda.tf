locals {
  banner_lambda_name = "${local.project_name}-banner-resize"
  banner_lambda_zip  = "${path.module}/build/banner-lambda.zip"
}

resource "aws_security_group" "banner_lambda" {
  name        = "${local.project_name}-banner-lambda-sg"
  description = "Conexoes de saida para PostgreSQL e endpoints AWS"
  vpc_id      = data.aws_vpc.default.id

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = local.tags
}

data "aws_route_table" "main" {
  count  = length(var.banner_gateway_endpoints) > 0 && length(var.banner_route_table_ids) == 0 ? 1 : 0
  vpc_id = data.aws_vpc.default.id

  filter {
    name   = "association.main"
    values = ["true"]
  }
}

resource "aws_vpc_endpoint" "banner_services" {
  for_each = var.banner_gateway_endpoints

  vpc_id            = data.aws_vpc.default.id
  service_name      = "com.amazonaws.${var.aws_region}.${each.key}"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = length(var.banner_route_table_ids) > 0 ? var.banner_route_table_ids : [data.aws_route_table.main[0].id]
  tags              = local.tags
}

resource "aws_cloudwatch_log_group" "banner_lambda" {
  name              = "/aws/lambda/${local.banner_lambda_name}"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_iam_role" "banner_lambda" {
  count = var.banner_lambda_execution_role_arn == "" ? 1 : 0
  name  = local.banner_lambda_name

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = local.tags
}

resource "aws_iam_role_policy" "banner_lambda" {
  count = var.banner_lambda_execution_role_arn == "" ? 1 : 0
  role  = aws_iam_role.banner_lambda[0].id
  name  = "process-banners"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.banner_tasks.arn
      },
      {
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = "arn:aws:s3:::${local.bucket_name}/banners/raw/*"
      },
      {
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "arn:aws:s3:::${local.bucket_name}/banners/processed/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.banner_lambda.arn}:log-stream:*"
      },
      {
        Effect = "Allow"
        Action = [
          "ec2:CreateNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DescribeSubnets",
          "ec2:DeleteNetworkInterface",
          "ec2:AssignPrivateIpAddresses",
          "ec2:UnassignPrivateIpAddresses"
        ]
        Resource = "*"
      }
    ]
  })
}

resource "aws_lambda_function" "banner" {
  function_name    = local.banner_lambda_name
  description      = "Redimensiona banners de jogos enviados pelo painel administrativo"
  role             = var.banner_lambda_execution_role_arn != "" ? var.banner_lambda_execution_role_arn : aws_iam_role.banner_lambda[0].arn
  handler          = "banner-lambda.handler"
  runtime          = "nodejs22.x"
  architectures    = ["x86_64"]
  filename         = local.banner_lambda_zip
  source_code_hash = filebase64sha256(local.banner_lambda_zip)
  memory_size      = 1024
  timeout          = 30

  vpc_config {
    subnet_ids         = data.aws_subnets.default.ids
    security_group_ids = [aws_security_group.banner_lambda.id]
  }

  environment {
    variables = {
      DATABASE_URL        = local.database_url
      S3_BUCKET_NAME      = local.bucket_name
    }
  }

  tags = local.tags

  depends_on = [
    aws_iam_role_policy.banner_lambda,
    aws_cloudwatch_log_group.banner_lambda,
    aws_vpc_endpoint.banner_services
  ]
}

resource "aws_lambda_event_source_mapping" "banner" {
  event_source_arn        = aws_sqs_queue.banner_tasks.arn
  function_name           = aws_lambda_function.banner.arn
  enabled                 = var.banner_lambda_trigger_enabled
  batch_size              = 2
  function_response_types = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = 2
  }

  depends_on = [aws_security_group.rds]
}
