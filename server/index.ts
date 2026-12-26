import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const cfg = loadConfig();
const app = await createApp(cfg);
const port = await app.listen();
console.log(`Krikbuzz Live on http://localhost:${port}`);
console.log(`db: ${cfg.databaseUrl ? 'postgres' : 'embedded'} | redis: ${cfg.redisUrl ? 'on' : 'off'} | ai: ${cfg.llm.map((p) => p.name).join(' > ') || 'off (template commentary, rule-based ask)'}`);

let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 8000).unref();
  void app.close().then(() => process.exit(0));
});
