import type { Config } from '../config.ts';

export interface Llm {
  enabled: boolean;
  /** Parsed JSON from the first provider that answers in time, or null. Never throws. */
  json(system: string, input: unknown, opts?: { timeoutMs?: number; maxTokens?: number }): Promise<any | null>;
}

export function createLlm(providers: Config['llm'], fetcher: typeof fetch = fetch): Llm {
  const restUntil = new Map<string, number>();
  return {
    enabled: providers.length > 0,
    async json(system, input, { timeoutMs = 4000, maxTokens = 600 } = {}) {
      const deadline = Date.now() + timeoutMs;
      for (const p of providers) {
        const left = deadline - Date.now();
        if (left < 200) break;
        if ((restUntil.get(p.name) ?? 0) > Date.now()) continue;
        try {
          const res = await fetcher(`${p.baseUrl}/chat/completions`, {
            method: 'POST',
            signal: AbortSignal.timeout(left),
            headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
            body: JSON.stringify({
              model: p.model, max_tokens: maxTokens, temperature: 0.4, response_format: { type: 'json_object' },
              ...(p.model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
              messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
            }),
          });
          if (!res.ok) {
            // Out of quota or misconfigured: leave it alone for a minute, use the next one.
            restUntil.set(p.name, Date.now() + 60_000);
            console.warn(`llm ${p.name}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
            continue;
          }
          const body: any = await res.json();
          const content: string = body.choices?.[0]?.message?.content ?? '';
          return JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, ''));
        } catch (e) {
          console.warn(`llm ${p.name}: ${(e as Error).message}`);
        }
      }
      return null;
    },
  };
}
