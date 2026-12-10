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

export async function chatCompletion(config: TranslationConfig, messages: ChatMessage[]): Promise<string> {
  const response = await fetch(chatCompletionsUrl(config.endpoint), {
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
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Chat completions request failed: HTTP ${response.status} ${response.statusText}`);
  }
  const data: unknown = await response.json();
  if (typeof data !== 'object' || data === null || !('choices' in data) || !Array.isArray(data.choices)) {
    throw new Error('Invalid chat completions response: missing choices.');
  }
  const content: unknown = data.choices[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Invalid chat completions response: missing message content.');
  }
  return content.trim();
}
