import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const cfg = loadConfig();
const app = await createApp(cfg);
const port = await app.listen();
console.log(`Krikbuzz Live on http://localhost:${port}`);
console.log(`db: ${cfg.databaseUrl ? 'postgres' : 'embedded'} | redis: ${cfg.redisUrl ? 'on' : 'off'} | ai: ${cfg.llm.map((p) => p.name).join(' > ') || 'off (template commentary, rule-based ask)'}`);

// A free host puts the service to sleep when no request arrives for a while, which would
// stop the match. Opt in with KEEP_AWAKE=1.
if (cfg.keepAwakeUrl) {
  setInterval(() => { fetch(`${cfg.keepAwakeUrl}/api/health`, { signal: AbortSignal.timeout(20_000) }).catch(() => {}); }, 5 * 60_000).unref();
}

let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(1), 8000).unref();
  void app.close().then(() => process.exit(0));
});
