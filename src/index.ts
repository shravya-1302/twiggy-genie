import './env.js';
import { app } from './app.js';
import { HOST, PORT, SIM_SPEED } from './config.js';
import { startSimulator } from './orders.js';
import { saveNow } from './store.js';

startSimulator();

const server = app.listen(PORT, HOST, () => {
  console.log(`Twiggy Commerce API listening on http://${HOST}:${PORT}`);
  console.log(`Order simulator speed: ${SIM_SPEED}x`);
});

function shutdown() {
  saveNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
