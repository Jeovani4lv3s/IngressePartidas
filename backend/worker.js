// Worker desacoplado: consome as filas SQS e executa o trabalho pesado fora da API.
//  - fila de banners       -> redimensiona a imagem em desenvolvimento (na AWS, a Lambda assume);
//  - fila de ingressos     -> gera o PDF do ingresso com QR code e grava no S3 (privado);
//  - fila de notificações  -> envia o e-mail de confirmação ao cliente (SNS e-mail).
// As duas últimas recebem o MESMO evento PEDIDO_CONFIRMADO, publicado uma vez no SNS (fan-out).
// Também devolve ao estoque as reservas de checkout vencidas.
// Reaproveita as mesmas camadas da API (src/lib e src/modules/*/model).
const { processBanner, failBanner, InvalidBannerError } = require('./src/modules/events/banner.service');
const Order = require('./src/modules/orders/order.model');
const Reservation = require('./src/modules/reservations/reservation.model');
const { generateTicketPdf } = require('./src/modules/tickets/ticket.pdf');
const { signDownloadToken } = require('./src/modules/tickets/ticket.token');
const storage = require('./src/lib/storage');
const queue = require('./src/lib/queue');
const notifier = require('./src/lib/notifier');
const db = require('./src/lib/db');
const { APP_PUBLIC_URL } = require('./src/config');

// Após N tentativas a tarefa é dada como perdida e a mensagem sai da fila
// (a DLQ de cada fila captura mensagens que derrubam o processo antes disso).
const MAX_ATTEMPTS = 3;
const SWEEP_INTERVAL_MS = 15000;

// Erro sem chance de sucesso em nova tentativa (ex.: imagem corrompida).
class PermanentError extends Error {}

const money = (n) => Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

// Executa a tarefa. Retorna true quando a mensagem pode sair da fila (sucesso ou falha definitiva)
// e false para tentar de novo. `onGiveUp` permite atualizar o estado após falha definitiva.
async function runTask(label, receiveCount, fn, onGiveUp) {
  try {
    await fn();
    return true;
  } catch (error) {
    console.error(`[Worker] ${label} falhou (tentativa ${receiveCount}):`, error.message);
    if (error instanceof PermanentError || error instanceof InvalidBannerError || receiveCount >= MAX_ATTEMPTS) {
      try {
        await onGiveUp?.();
        return true; // A mensagem já foi tratada como falha definitiva.
      } catch (markError) {
        console.error(`[Worker] Não foi possível registrar a falha de ${label}:`, markError.message);
      }
    }
    return false;
  }
}

// ---------- 1. Banner do jogo ----------
async function processMessage(task, { receiveCount = 1 } = {}) {
  console.log(`[Worker] Banner do evento ${task.eventId} (tentativa ${receiveCount})`);
  return runTask(
    `banner ${task.eventId}`,
    receiveCount,
    () => processBanner(task),
    () => failBanner(task)
  );
}

// ---------- 2. PDF do ingresso (assinante 1 do PEDIDO_CONFIRMADO) ----------
async function processTicket(task, { receiveCount = 1 } = {}) {
  const { order, event } = task;
  console.log(`[Worker] PDF do ingresso ${order?.id} (tentativa ${receiveCount})`);
  return runTask(`PDF ${order?.id}`, receiveCount, async () => {
    if (!order?.id) throw new PermanentError('Mensagem sem pedido.');
    const pdf = await generateTicketPdf(order, event);
    await storage.saveTicket(order.id, pdf); // S3 (prefixo privado tickets/)
    await Order.setTicketStatus(order.id, 'ready'); // RDS
  }, async () => {
    if (order?.id) await Order.setTicketStatus(order.id, 'failed'); // permite pedir de novo pela tela
  });
}

function confirmationEmail(order, event) {
  const teams = event ? `${event.teamHome} x ${event.teamAway}` : order.eventName;
  const date = event ? new Date(event.date).toLocaleString('pt-BR', { dateStyle: 'full', timeStyle: 'short', timeZone: 'America/Fortaleza' }) : '';
  const link = `${APP_PUBLIC_URL}/tickets/${encodeURIComponent(order.id)}/download?token=${signDownloadToken(order.id)}`;
  return {
    subject: `Ingresso confirmado: ${teams}`,
    text: [
      `Olá, ${order.customerName}!`,
      '',
      'Sua compra foi confirmada. Bom jogo!',
      '',
      `Jogo: ${teams}`,
      event ? `Estádio: ${event.stadium}` : null,
      date ? `Data: ${date}` : null,
      `Setor: ${order.sectorName || 'Arquibancada'}`,
      `Quantidade: ${order.quantity}`,
      `Total pago: ${money(order.total)}`,
      `Código localizador: ${order.id}`,
      '',
      'Baixe o seu ingresso (PDF com QR code):',
      link,
      '',
      `Você também encontra seus ingressos em ${APP_PUBLIC_URL}/meus-ingressos.html`
    ].filter((l) => l !== null).join('\n')
  };
}

// ---------- 3. E-mail ao cliente (assinante 2 do PEDIDO_CONFIRMADO) ----------
async function processNotification(task, { receiveCount = 1 } = {}) {
  const { order, event } = task;
  console.log(`[Worker] E-mail do pedido ${order?.id} (tentativa ${receiveCount})`);
  return runTask(`e-mail ${order?.id}`, receiveCount, async () => {
    if (!order?.id || !order.customerEmail) throw new PermanentError('Mensagem sem pedido ou sem e-mail.');
    const { subject, text } = confirmationEmail(order, event);
    await notifier.sendEmail({ to: order.customerEmail, subject, text });
  });
}

const HANDLERS = { banner: processMessage, ticket: processTicket, notification: processNotification };

// Tarefas da fila local (desenvolvimento): o tipo vem na própria mensagem
function localHandler(task) {
  if (task.type === 'ORDER_CONFIRMED') return HANDLERS[task.target];
  return processMessage;
}

// Devolve ao estoque as reservas de checkout vencidas
async function sweepReservations() {
  try {
    const eventIds = await Reservation.releaseExpired();
    if (eventIds.length) {
      console.log(`[Worker] Reservas vencidas devolvidas ao estoque (jogos: ${eventIds.join(', ')})`);
    }
    return eventIds;
  } catch (error) {
    console.warn('[Worker] Falha ao liberar reservas vencidas:', error.message);
    return [];
  }
}

async function pollQueue({ kind, url }) {
  let processed = 0;
  let messages = [];
  try {
    messages = await queue.receiveTasks(url);
  } catch (error) {
    console.warn(`[Worker SQS] Erro ao buscar mensagens (${kind}):`, error.message);
    return 0;
  }
  for (const item of messages) {
    const done = await HANDLERS[kind](item.data, { receiveCount: item.receiveCount });
    if (!done) continue;
    try {
      await queue.deleteMessage(url, item.receiptHandle);
      processed++;
    } catch (delErr) {
      console.warn(`[Worker SQS] Erro ao deletar mensagem (${kind}):`, delErr.message);
    }
  }
  return processed;
}

async function runOnce() {
  let processedCount = 0;

  // 1. Filas AWS SQS, em paralelo (long polling em cada uma)
  if (queue.hasSqs()) {
    const counts = await Promise.all(queue.configuredQueues().map(pollQueue));
    processedCount += counts.reduce((a, b) => a + b, 0);
  }

  // 2. Fila local (fallback para dev)
  let localTask = queue.pullLocalTask();
  while (localTask) {
    await localHandler(localTask)(localTask, { receiveCount: MAX_ATTEMPTS });
    processedCount++;
    localTask = queue.pullLocalTask();
  }

  // 3. Reservas vencidas
  await sweepReservations();

  return processedCount;
}

let isRunning = true;

async function startLoop() {
  console.log('========================================================');
  console.log('Worker desacoplado iniciado');
  console.log(`Filas SQS: ${queue.configuredQueues().map((q) => q.kind).join(', ') || 'nenhuma (fila local)'}`);
  console.log(`RDS: ${db.isConfigured() ? 'Conectado' : 'Fallback store.json'}`);
  console.log(`S3: ${process.env.S3_BUCKET_NAME || 'Local uploads/'}`);
  console.log(`E-mail: ${notifier.isEnabled() ? 'Amazon SNS (e-mail)' : 'local (data/outbox)'}`);
  console.log('========================================================');

  let lastSweep = 0;
  while (isRunning) {
    try {
      if (queue.hasSqs()) {
        await Promise.all(queue.configuredQueues().map(pollQueue));
        if (Date.now() - lastSweep > SWEEP_INTERVAL_MS) {
          lastSweep = Date.now();
          await sweepReservations();
        }
      } else {
        await runOnce();
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    } catch (err) {
      console.error('[Worker Loop] Erro na iteração:', err.message);
    }
  }
}

function stop() {
  console.log('\n[Worker] Finalizando worker de forma graciosa...');
  isRunning = false;
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

if (require.main === module) {
  const isOnce = process.argv.includes('--once');
  if (isOnce) {
    runOnce().then((count) => {
      console.log(`[Worker] Execução única finalizada. ${count} tarefas processadas.`);
      process.exit(0);
    });
  } else {
    startLoop().catch((err) => {
      console.error('[Worker] Falha fatal no loop do worker:', err);
      process.exit(1);
    });
  }
}

module.exports = {
  runOnce,
  processMessage,
  processTicket,
  processNotification,
  sweepReservations
};
