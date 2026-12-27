import './env.js';
import { app } from './app.js';
import { HOST, PORT, SIM_SPEED } from './config.js';
import { startSimulator } from './orders.js';
import { flush, STORE_KIND } from './store.js';

startSimulator();

const server = app.listen(PORT, HOST, () => {
  console.log(`Twiggy Commerce API listening on http://${HOST}:${PORT}`);
  console.log(`Order simulator speed: ${SIM_SPEED}x`);
  console.log(`Data store: ${STORE_KIND}`);
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(0), 5000).unref();
  flush()
    .catch(() => {})
    .finally(() => {
      clearTimeout(force);
      server.close(() => process.exit(0));
    });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
