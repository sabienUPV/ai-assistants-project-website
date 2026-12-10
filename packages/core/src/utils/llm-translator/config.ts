export type TranslationMode = 'strict' | 'general';

export const DEFAULT_OLLAMA_URL = 'http://localhost:11434/v1';
export const DEFAULT_LLM_MODEL = 'translategemma:4b';

export interface TranslateOptions {
  mode?: TranslationMode;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  context?: string;
  /** Legacy aliases for endpoint and model. */
  ollamaUrl?: string;
  llmModel?: string;
  debug?: boolean;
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
    endpoint: options.endpoint || options.ollamaUrl || env[`${prefix}_URL`] || env.OLLAMA_URL || DEFAULT_OLLAMA_URL,
    model: options.model || options.llmModel || env[`${prefix}_MODEL`] || env.LLM_MODEL ||
      (mode === 'strict' ? DEFAULT_LLM_MODEL : 'llama3.2'),
    apiKey: options.apiKey ?? (env[`${prefix}_API_KEY`] || undefined),
    timeoutMs: timeout,
  };
}
