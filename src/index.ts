import { loadConfig } from './config.js';
import { createApp } from './server.js';
import { logSafeEvent } from './privacy.js';

const config = loadConfig();
const app = createApp(config);

const server = app.listen(config.port, '0.0.0.0', () => {
  logSafeEvent({
    requestId: 'startup',
    event: 'server_started',
    status: `listening_port_${config.port}`,
  });
});

function shutdown(signal: string): void {
  logSafeEvent({
    requestId: 'shutdown',
    event: 'server_stopping',
    status: signal,
  });
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
