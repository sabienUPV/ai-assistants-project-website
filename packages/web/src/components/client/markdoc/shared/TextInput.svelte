<script lang="ts">
  let {
    label,
    maxCharacters = 500,
    placeholderText,
    tooLongMessage,
  }: {
    label?: string;
    maxCharacters?: number;
    placeholderText: string;
    tooLongMessage: string;
  } = $props();

  let userText = $state('');
  let currentLength = $derived(userText.length);
  let isOverLimit = $derived(currentLength > maxCharacters);
</script>

<div class="text-input-container">
  <textarea
    class="prompt-textarea"
    class:error-border={isOverLimit}
    class:error-text={isOverLimit}
    aria-label={label || placeholderText}
    aria-invalid={isOverLimit}
    data-max-characters={maxCharacters}
    placeholder={placeholderText}
    rows="4"
    bind:value={userText}
  ></textarea>

  <div class="textarea-validation-container">
    {#if currentLength > 0}
      <span class="textarea-character-count" class:error-text={isOverLimit}>
        {currentLength}/{maxCharacters}
      </span>
    {/if}
    {#if isOverLimit}
      <span class="textarea-error-message">{tooLongMessage}</span>
    {/if}
  </div>
</div>

<style>
  .text-input-container { display: flex; flex-direction: column; gap: 0.5rem; width: 100%; max-width: 800px; }
  .prompt-textarea {
    width: 100%; padding: 1rem; border: 2px solid #cbd5e1; border-radius: 8px;
    font-family: inherit; font-size: 1.1rem; resize: vertical; transition: border-color 0.2s;
  }
  .prompt-textarea:focus { outline: none; border-color: var(--color-primary, #3b82f6); }
  .error-border { border-color: #ef4444 !important; }
  .error-text { color: #ef4444 !important; }
  .textarea-validation-container { display: flex; flex-direction: column; gap: 0.25rem; }
  .textarea-character-count { font-size: 0.9rem; color: #64748b; }
  .textarea-error-message { font-size: 0.9rem; color: #ef4444; }
</style>
