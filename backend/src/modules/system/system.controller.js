// Health check do ALB.
const os = require('node:os');

// GET /health - usado pelo health check do ALB
function health(req, res) {
  res.json({
    status: 'ok',
    service: 'stadium-tickets-api',
    instance: {
      hostname: os.hostname(),
      platform: os.platform(),
      uptime: process.uptime()
    },
    awsServices: {
      ec2: process.env.EC2_INSTANCE_ID || 'executando-na-instancia-ec2',
      rds: !!(process.env.DATABASE_URL || process.env.DB_HOST),
      s3: !!process.env.S3_BUCKET_NAME,
      sqsSns: !!(process.env.SQS_QUEUE_URL || process.env.SNS_TOPIC_ARN),
      orderFanout: !!(process.env.SNS_ORDER_EVENTS_TOPIC_ARN && process.env.SQS_TICKETS_QUEUE_URL && process.env.SQS_NOTIFICATIONS_QUEUE_URL),
      emailSns: !!process.env.SNS_CUSTOMER_EMAIL_TOPIC_ARN
    }
  });
}

module.exports = { health };
