import { createApp } from './app.js';
import { logger } from './utils/logger.js';

const app = createApp();
app.startBackgroundServices();
if (app.config.enableEvalHooks) {
  app.ensureDemoCitySeeded();
}

app.server.listen(app.config.port, app.config.host, () => {
  logger.info('Tomato Live server listening', {
    url: `http://localhost:${app.config.port}`,
    docs: `http://localhost:${app.config.port}/docs`,
    ws: `ws://localhost:${app.config.port}/ws`,
    eval_hooks_enabled: app.config.enableEvalHooks,
    webhook_secret_configured: Boolean(app.config.paymentWebhookSecret),
  });
});

function shutdown(signal) {
  logger.info('Shutting down Tomato Live', { signal });
  app.stopBackgroundServices();
  app.server.close(() => {
    app.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
