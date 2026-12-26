import type { Config } from '../server/config.ts';
import type { Llm } from '../server/ai/llm.ts';

export const testConfig = (over: Partial<Config> = {}): Config => ({
  port: 0, databaseUrl: null, dataDir: null, redisUrl: null, jwtSecret: 'test-secret', adminEmail: 'admin@test.dev', adminPassword: 'admin-pass',
  ballMs: 100, overs: 5, replayMax: 3000, ballsKeep: 0, leaseMs: 8000, commentaryMs: 50, commentaryDaily: 1000, llm: [], instance: 'test', ...over,
});
export const noLlm: Llm = { enabled: false, json: async () => null };
/** A stand-in model that always gives this reply. */
export const fakeLlm = (reply: (system: string, input: any) => unknown): Llm => ({ enabled: true, json: async (s, i) => reply(s, i) });
/** Repeatable random numbers. */
export function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
