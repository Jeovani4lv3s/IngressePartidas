const sharp = require('sharp');
const Event = require('./event.model');
const storage = require('../../lib/storage');

class InvalidBannerError extends Error {}

async function processBanner(task) {
  const event = await Event.findById(task.eventId);
  if (!event || event.bannerUrl !== task.bannerUrl || event.processingStatus !== 'pending') return 'skipped';

  const original = await storage.loadImage(task);
  if (!original) throw new InvalidBannerError('Imagem original ausente.');

  let thumbnail;
  try {
    thumbnail = await sharp(original)
      .resize({ width: 400, height: 260, fit: 'cover', position: 'center' })
      .jpeg({ quality: 80, progressive: true })
      .toBuffer();
  } catch (error) {
    throw new InvalidBannerError('Imagem inválida para redimensionamento.', { cause: error });
  }

  const thumbnailUrl = await storage.saveThumbnail(thumbnail, task.s3Key || task.bannerUrl);
  if (!(await Event.finishBanner(task.eventId, task.bannerUrl, 'completed', thumbnailUrl))) return 'skipped';

  return 'completed';
}

function failBanner(task) {
  return Event.finishBanner(task.eventId, task.bannerUrl, 'failed');
}

module.exports = { processBanner, failBanner, InvalidBannerError };
