<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { IS_AI_INTEGRATION_ENABLED } from '@core-utils/ai-integration';
  import { siteConfig } from '@site-config';
  import { readActivityInputs } from './activity-inputs';

  let {
    children,
    contextForAI,
    buttonText,
    loadingMessage,
    errorMessage,
  }: {
    children?: Snippet;
    contextForAI: string;
    buttonText: string;
    loadingMessage: string;
    errorMessage: string;
  } = $props();

  let container: HTMLDivElement;
  let hasValue = $state(false);
  let isOverLimit = $state(false);
  let feedbackText = $state('');
  let feedbackStatus = $state<'loading' | 'success' | 'error' | null>(null);
  let requestVersion = 0;
  let aiIntegrationEnabled = $derived(import.meta.env.DEV || (IS_AI_INTEGRATION_ENABLED && contextForAI));
  let isButtonDisabled = $derived(!hasValue || isOverLimit || feedbackStatus === 'loading');

  function collectInputs() {
    return readActivityInputs(container.querySelectorAll('textarea'));
  }

  function syncInputs() {
    const state = collectInputs();
    hasValue = state.hasValue;
    isOverLimit = state.isOverLimit;
  }

  function handleInput() {
    requestVersion += 1;
    feedbackText = '';
    feedbackStatus = null;
    syncInputs();
  }

  onMount(syncInputs);

  async function checkResponse() {
    const state = collectInputs();
    hasValue = state.hasValue;
    isOverLimit = state.isOverLimit;
    if (!state.hasValue || state.isOverLimit || feedbackStatus === 'loading') return;

    const currentRequest = ++requestVersion;
    feedbackStatus = 'loading';
    feedbackText = loadingMessage;

    try {
      let message: string;
      if (siteConfig.aiLlmApiUrl) {
        const response = await fetch(siteConfig.aiLlmApiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ inputs: state.inputs, context: contextForAI }),
        });
        if (!response.ok) throw new Error(`Status ${response.status}`);
        const data: { message?: unknown } = await response.json();
        if (typeof data.message !== 'string' || !data.message.trim()) {
          throw new Error('AI response did not contain a message.');
        }
        message = data.message;
      } else if (import.meta.env.DEV) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        const fields = state.inputs.map(input => `${input.label}: ${input.value}`).join('\n');
        message = `SIMULATED RESPONSE\n\nInputs:\n${fields}\n\nContext:\n${contextForAI}`;
      } else {
        throw new Error('AI feedback URL is not configured.');
      }
      if (currentRequest !== requestVersion) return;
      feedbackText = message;
      feedbackStatus = 'success';
    } catch (error) {
      console.error('AI feedback request failed:', error);
      if (currentRequest !== requestVersion) return;
      feedbackText = errorMessage;
      feedbackStatus = 'error';
    }
  }
</script>

<div class="activity" bind:this={container} oninput={handleInput}>
  {@render children?.()}
  {#if aiIntegrationEnabled}
    <div class="ai-interaction-zone">
      <button class="check-btn" type="button" disabled={isButtonDisabled} onclick={checkResponse}>
        {buttonText}
      </button>
      {#if feedbackText}
        <div class="ai-feedback {feedbackStatus}" aria-live="polite">{feedbackText}</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .activity { width: 100%; }
  .ai-interaction-zone { display: flex; flex-direction: column; align-items: flex-start; gap: 1rem; margin-top: 1rem; max-width: 800px; }
  .check-btn {
    background-color: var(--color-secondary, #1e293b); color: white; padding: 0.75rem 1.5rem;
    border: none; border-radius: 6px; font-weight: 600; cursor: pointer; transition: opacity 0.2s;
  }
  .check-btn:hover:not(:disabled) { opacity: 0.9; }
  .check-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .ai-feedback {
    width: 100%; padding: 1rem; border-radius: 8px; background-color: #f8fafc;
    border-left: 4px solid #94a3b8; white-space: pre-wrap;
  }
  .success { border-left-color: #22c55e; background-color: #f0fdf4; }
  .error { border-left-color: #ef4444; background-color: #fef2f2; }
  .loading { animation: pulse 1.5s infinite; }
  @keyframes pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.6; }
  }
</style>
