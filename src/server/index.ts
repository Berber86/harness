import { killAllShells } from '../shell.js';
import { createAppServer } from './app.js';

const port = Number(process.env.PORT ?? 8787);
const managed = process.env.HARNESS_MANAGED === '1';

// A local tool must not die because one socket failed: a flaky network or a
// VPN hiccup used to close the whole app (and the terminal window with it).
process.on('uncaughtException', (error) => {
  console.error('Внутренняя ошибка (программа продолжает работать):', error instanceof Error ? error.message : error);
});
process.on('unhandledRejection', (reason) => {
  console.error('Внутренняя ошибка (программа продолжает работать):', reason instanceof Error ? reason.message : reason);
});

const server = createAppServer({
  onRestart: managed
    ? () => {
        setTimeout(() => {
          server.close(() => process.exit(42));
          setTimeout(() => process.exit(42), 500).unref();
        }, 50);
      }
    : undefined,
});

// Allow a newly launched start.bat / start.command to replace an older instance cleanly.
server.on('request', (req) => {
  if (req.method === 'POST' && req.url === '/__shutdown') {
    const remote = req.socket.remoteAddress ?? '';
    if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') {
      setTimeout(() => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
      }, 30);
    }
  }
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    // Another copy is already running (the launcher asks it to exit first, but it
    // may be an older build without /__shutdown). Exiting with a known code lets
    // start.bat / start.command simply open the browser at the running copy.
    console.error(`Порт ${port} занят: похоже, «Мой помощник» уже запущен в другом окне.`);
    process.exit(3);
  }
  console.error('Не удалось запустить программу:', error.message);
  process.exit(1);
});

// Окно закрыли — не оставляем за собой команды, которые модель успела запустить.
// `exit` срабатывает и на обычный выход, и на process.exit(0) из /__shutdown.
process.on('exit', () => killAllShells());
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => process.exit(0));
}

server.listen(port, '0.0.0.0', () => {
  console.log(`Мой помощник открыт: http://localhost:${port}`);
});
