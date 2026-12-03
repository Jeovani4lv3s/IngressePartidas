const db = require('./lib/db');
const { ensureDirectories } = require('./lib/localStore');

// Inicializa o esquema do RDS ou prepara o armazenamento local de desenvolvimento.
async function bootstrap() {
  if (!db.isConfigured()) ensureDirectories();
  await db.ensureRelationalSchema();
}

module.exports = bootstrap;
