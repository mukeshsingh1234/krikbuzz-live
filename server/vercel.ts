import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

// The timers run only while Vercel keeps the instance awake for a request or socket.
// Whoever comes after a quiet spell wakes the match, which then catches up (see wake() in app.ts).
const app = await createApp({ ...loadConfig(), serverless: true, leaseMs: 3500 });
app.start();

export default app.server;
