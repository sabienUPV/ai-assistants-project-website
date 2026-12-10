export type TranslationMode = 'strict' | 'general';

// Ollama's local OpenAI-compatible /v1 API, not its native /api endpoints.
const DEFAULT_STRICT_URL = 'http://localhost:11434/v1';
const DEFAULT_STRICT_MODEL = 'translategemma:4b';
const DEFAULT_GENERAL_MODEL = 'llama3.2';

export interface TranslateOptions {
  mode?: TranslationMode;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  context?: string;
  debug?: boolean;
  signal?: AbortSignal;
}

export interface TranslationConfig {
  mode: TranslationMode;
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
}

export function resolveTranslationConfig(
  options: TranslateOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): TranslationConfig {
  const mode = options.mode ?? env.TRANSLATION_MODE ?? 'strict';
  if (mode !== 'strict' && mode !== 'general') {
    throw new Error(`Invalid translation mode "${mode}"; expected strict or general.`);
  }
  const prefix = mode === 'strict' ? 'TRANSLATION_STRICT' : 'TRANSLATION_GENERAL';
  const timeout = options.timeoutMs ?? Number(env.TRANSLATION_TIMEOUT_MS || 120000);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new Error('TRANSLATION_TIMEOUT_MS must be a positive integer.');
  }
  return {
    mode,
    endpoint: options.endpoint || env[`${prefix}_URL`] || DEFAULT_STRICT_URL,
    model: options.model || env[`${prefix}_MODEL`] ||
      (mode === 'strict' ? DEFAULT_STRICT_MODEL : DEFAULT_GENERAL_MODEL),
    apiKey: options.apiKey ?? (env[`${prefix}_API_KEY`] || undefined),
    timeoutMs: timeout,
  };
}
