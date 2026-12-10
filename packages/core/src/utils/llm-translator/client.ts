import { setTimeout as sleep } from 'node:timers/promises';
import type { TranslationConfig } from './config.js';

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export function chatCompletionsUrl(base: string): string {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Translation endpoint must be an HTTP(S) base URL without credentials, query, or fragment.');
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = `${path.endsWith('/v1') ? path : `${path}/v1`}/chat/completions`;
  return url.toString();
}

// Total scheduled delay is under two hours; each request also has its own timeout.
export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000, 60000, 300000, 900000, 1800000, 3600000];

export class TransientRequestError extends Error {}

export async function retryTransient<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  wait: (ms: number, signal?: AbortSignal) => Promise<void> = async (ms, abortSignal) => {
    await sleep(ms, undefined, { signal: abortSignal });
  },
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof TransientRequestError) || attempt >= RETRY_DELAYS_MS.length) throw error;
      const delay = RETRY_DELAYS_MS[attempt];
      console.warn(`Translation request failed (${String(error)}); retrying in ${delay / 1000}s.`);
      try {
        await wait(delay, signal);
      } catch (waitError) {
        signal?.throwIfAborted();
        throw waitError;
      }
    }
  }
}

export async function chatCompletion(config: TranslationConfig, messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  const url = chatCompletionsUrl(config.endpoint);
  return retryTransient(async () => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: config.model,
          messages,
          stream: false,
          temperature: 0.1,
          top_p: 0.5,
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]) : AbortSignal.timeout(config.timeoutMs),
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw new TransientRequestError('Chat completions network request failed.', { cause: error });
    }
    if (!response.ok) {
      const message = `Chat completions request failed: HTTP ${response.status} ${response.statusText}`;
      if (response.status === 429 || response.status >= 500) throw new TransientRequestError(message);
      throw new Error(message);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof TypeError || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))) {
        throw new TransientRequestError('Chat completions response body failed.', { cause: error });
      }
      throw error;
    }
    if (typeof data !== 'object' || data === null || !('choices' in data) || !Array.isArray(data.choices)) {
      throw new Error('Invalid chat completions response: missing choices.');
    }
    const content: unknown = data.choices[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Invalid chat completions response: missing message content.');
    }
    return content.trim();
  }, signal);
}
