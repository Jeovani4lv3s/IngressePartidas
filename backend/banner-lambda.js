const db = require('./src/lib/db');
const { publicUrl } = require('./src/lib/storage');
const { processBanner, failBanner, InvalidBannerError } = require('./src/modules/events/banner.service');

function readTask(body, bucket) {
  const task = JSON.parse(body);
  if (task?.type !== 'RESCALE_BANNER' || typeof task.eventId !== 'string' || !task.eventId ||
      task.s3Bucket !== bucket || typeof task.s3Key !== 'string' ||
      !/^banners\/raw\/[\w.-]+$/.test(task.s3Key)) {
    throw new Error('Mensagem de banner inválida.');
  }
  const { eventId, s3Key } = task;
  return { eventId, s3Bucket: bucket, s3Key, bannerUrl: publicUrl(s3Key) };
}

async function handler(event, context) {
  if (context) context.callbackWaitsForEmptyEventLoop = false;
  const bucket = process.env.S3_BUCKET_NAME;
  if (!bucket || !db.isConfigured()) throw new Error('Configure o bucket S3 e o PostgreSQL da Lambda.');

  const batchItemFailures = [];
  for (const record of event.Records) {
    try {
      const task = readTask(record.body, bucket);
      let status;
      try {
        status = await processBanner(task);
      } catch (error) {
        if (!(error instanceof InvalidBannerError)) throw error;
        const updated = await failBanner(task);
        status = updated ? 'failed' : 'skipped';
      }
      console.info('Banner processado', { eventId: task.eventId, messageId: record.messageId, status });
    } catch (error) {
      console.error('Falha ao processar mensagem de banner', { messageId: record.messageId, error: error.message });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}

module.exports = { handler };
