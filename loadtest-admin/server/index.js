import { loadConfig } from './config.js';
import { createApp } from './app.js';

const cfg = loadConfig();
const { app, orch } = createApp(cfg);
const server = app.listen(cfg.port, () => {
  console.log(`Load Testing admin listening on http://localhost:${cfg.port}`);
  if (!cfg.allowedHosts.length) console.warn('WARNING: ALLOWED_TARGET_HOSTS is empty - no target can be tested until approved hosts are configured.');
});
const shutdown = async () => { await orch.shutdown(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000); };
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
