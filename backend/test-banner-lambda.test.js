const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const sharp = require('sharp');
const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'banner-lambda-test-'));
process.env.S3_BUCKET_NAME = 'banner-test';
process.env.AWS_REGION = 'us-east-1';
process.env.SQS_QUEUE_URL = 'https://sqs.example/banner';
process.env.SQS_TICKETS_QUEUE_URL = 'https://sqs.example/ticket';
process.env.SQS_NOTIFICATIONS_QUEUE_URL = 'https://sqs.example/notification';
process.env.WORKER_CONSUME_BANNERS = 'false';

const db = require('./src/lib/db');
const Event = require('./src/modules/events/event.model');
const queue = require('./src/lib/queue');
const { publicUrl } = require('./src/lib/storage');
const { handler } = require('./banner-lambda');

before(async () => {
  await db.ensureRelationalSchema();
});

after(async () => {
  await db.getPool()?.end();
  rmSync(process.env.DATA_DIR, { recursive: true, force: true });
});

const keyFor = (name) => `banners/raw/${name}.png`;
const recordFor = (eventId, name) => ({
  messageId: name,
  body: JSON.stringify({ type: 'RESCALE_BANNER', eventId, s3Bucket: 'banner-test', s3Key: keyFor(name) })
});

function createEvent(id, banner) {
  return Event.create({
    id, teamHome: 'Ceará SC', teamAway: 'Fortaleza EC', stadium: 'Arena Castelão',
    date: '2026-12-09T16:00:00', price: 80, available: 100,
    bannerUrl: publicUrl(keyFor(banner)), processingStatus: 'pending'
  });
}

test('O worker da EC2 consome PDFs e notificações, sem consumir a fila de banners', () => {
  assert.deepEqual(queue.configuredQueues().map(({ kind }) => kind), ['ticket', 'notification']);
  assert.equal(queue.hasSqs(), true);
});

test('A Lambda devolve apenas falhas recuperáveis ou inválidas de fila no lote', async (t) => {
  if (!db.isConfigured()) t.mock.method(db, 'isConfigured', () => true);
  await createEvent('valid-event', 'valid');
  await createEvent('corrupt-event', 'corrupt');
  await createEvent('retry-event', 'retry');

  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'blue' } }).png().toBuffer();
  const objects = new Map();
  t.mock.method(S3Client.prototype, 'send', async (command) => {
    if (command instanceof GetObjectCommand) {
      if (command.input.Key === keyFor('retry')) throw new Error('S3 indisponível');
      const source = command.input.Key === keyFor('corrupt') ? Buffer.from('arquivo inválido') : image;
      return { Body: { transformToByteArray: async () => source } };
    }
    assert.ok(command instanceof PutObjectCommand);
    objects.set(command.input.Key, command.input.Body);
    return {};
  });

  const valid = recordFor('valid-event', 'valid');
  const result = await handler({ Records: [
    valid, valid, recordFor('corrupt-event', 'corrupt'), recordFor('retry-event', 'retry'),
    { messageId: 'malformed', body: '{}' }
  ] });
  assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: 'retry' }, { itemIdentifier: 'malformed' }] });
  assert.equal(objects.size, 1);
  const [[thumbnailKey, contents]] = objects;
  assert.match(thumbnailKey, /^banners\/processed\/thumb-[a-f0-9]{64}\.jpg$/);
  const { format, width, height } = await sharp(contents).metadata();
  assert.deepEqual({ format, width, height }, { format: 'jpeg', width: 400, height: 260 });
  const saved = await Event.findById('valid-event');
  assert.equal(saved.thumbnailUrl, publicUrl(thumbnailKey));
  assert.equal(saved.processingStatus, 'completed');
  assert.equal((await Event.findById('corrupt-event')).processingStatus, 'failed');
  assert.equal((await Event.findById('retry-event')).processingStatus, 'pending');
});

test('Uma entrega atrasada não altera o jogo se o banner mudou durante o processamento', async (t) => {
  if (!db.isConfigured()) t.mock.method(db, 'isConfigured', () => true);
  await createEvent('replaced-event', 'original');
  const replacementUrl = publicUrl(keyFor('replacement'));
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer();

  t.mock.method(S3Client.prototype, 'send', async (command) => {
    if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: async () => image } };
    await Event.update('replaced-event', { bannerUrl: replacementUrl });
    return {};
  });

  assert.deepEqual(await handler({ Records: [recordFor('replaced-event', 'original')] }), { batchItemFailures: [] });
  const pending = await Event.findById('replaced-event');
  assert.equal(pending.processingStatus, 'pending');
  assert.equal(pending.thumbnailUrl ?? null, null);
  assert.deepEqual(await handler({ Records: [recordFor('replaced-event', 'replacement')] }), { batchItemFailures: [] });
  assert.equal((await Event.findById('replaced-event')).processingStatus, 'completed');
  assert.equal((await Event.findById('replaced-event')).bannerUrl, replacementUrl);
});
