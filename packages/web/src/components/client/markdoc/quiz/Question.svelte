<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Answer } from '@core-types/quiz';

  interface Props {
    answers: Answer[];
    promptId: string;
    children?: Snippet; // Prompt and answer cards, rendered at build time
    localizedTexts?: {
      correctAnswerLabel?: string;
      incorrectAnswerLabel?: string;
      printAnswerExplanationsLabel?: string;
      printAnswerNoExplanationLabel?: string;
    };
  }
  const { answers, promptId, children, localizedTexts }: Props = $props();

  // Local state for the question.
  let status = $state<'playing' | 'revealed'>('playing');
  let selectedAnswer = $state<Answer | null>(null);

  // When every answer is correct (open-ended question), only the selected answer is highlighted.
  const allCorrect = $derived(answers.length > 0 && answers.every(ans => ans.isCorrect));

  // When every answer repeats the same explanation, the per-answer breakdown is redundant.
  const hasIdenticalExplanations = $derived(
    answers.length > 0 &&
    answers.every(ans => ans.explanation) &&
    new Set(answers.map(ans => ans.explanation)).size === 1
  );

  // Reference to the question container.
  let container: HTMLElement;

  // References to the slide clones used for printing.
  let clonedSlides: HTMLElement[] | null = null;

  function findSlideElement() {
    return container.closest<HTMLElement>('.markdoc-slide');
  }

  // The answer cards are static HTML, so their state is reflected with classes and attributes.
  $effect(() => {
    if (!container) return;

    container.querySelectorAll<HTMLElement>('.answer-btn').forEach((card, index) => {
      const answer = answers[index];
      const isSelected = selectedAnswer === answer;
      card.classList.toggle('is-selected', isSelected);
      card.classList.toggle('is-correct', answer.isCorrect && (!allCorrect || isSelected));

      const button = card.querySelector<HTMLButtonElement>('.answer-select');
      if (button) button.disabled = status === 'revealed';
    });
  });

  function handleClick(event: Event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('.answer-select');
    if (!button) return;

    const buttons = Array.from(container.querySelectorAll('.answer-select'));
    const answer = answers[buttons.indexOf(button)];
    if (answer) guess(answer);
  }

  function guess(answer: Answer) {
    if (status === 'revealed') return;
    
    status = 'revealed';
    selectedAnswer = answer;

    // Unlock the parent slide after an answer is selected.
    // Find the slide in the DOM because the answer button handler does not capture it.
    const slide = findSlideElement();
    if (slide) slide.dataset.locked = 'false';
    
    // Update the global score through a bubbling DOM event.
    container.dispatchEvent(new CustomEvent('quizanswer', {
      detail: { isCorrect: answer.isCorrect },
      bubbles: true, // Allow the event to bubble up to the quiz.
      composed: true
    }));

    // Notify the slideshow that this slide is no longer locked.
    container.dispatchEvent(new CustomEvent('slidestatechanged', { 
      bubbles: true, 
      composed: true 
    }));
  }

  // Restore the question to its initial state.
  function resetQuestion(slide: HTMLElement | null) {
    status = 'playing';
    selectedAnswer = null;
    
    // Lock the slide until the question is answered again.
    if (slide) slide.dataset.locked = 'true';
  }

  function cloneNodeBeforePrint(slide: HTMLElement | null) {
    if (!slide) return;

    // Keep the original slide's print classes off the clones.
    slide.classList.remove('no-print');
    
    // Clone the slide and all its children.
    const clonedUnrevealedSlide = slide.cloneNode(true) as HTMLElement;

    const clonedUnrevealedSlideContainer = clonedUnrevealedSlide.querySelector<HTMLElement>('.question-container');
    if (!clonedUnrevealedSlideContainer) return;

    // Mark the first clone for print-only rendering and revealed-answer styling.
    // The revealed clone inherits this class before it is removed from the first clone.
    clonedUnrevealedSlideContainer.classList.add('print-question-clone', 'is-revealed');

    const clonedRevealedSlide = clonedUnrevealedSlide.cloneNode(true) as HTMLElement;

    // Keep the first clone unrevealed; the second clone shows the revealed answer.
    clonedUnrevealedSlideContainer.classList.remove('is-revealed');

    // Open the explanations in the revealed clone for printing.
    const detailsElement = clonedRevealedSlide.querySelector<HTMLDetailsElement>('details.explanations');
    if (detailsElement) detailsElement.open = true;

    // Show the clones only in print.
    clonedUnrevealedSlide.classList.add('print-only'); 
    clonedRevealedSlide.classList.add('print-only');

    // Hide the original slide in print.
    slide.classList.add('no-print');

    // Insert the clones below the original. Insert the revealed clone first so the
    // unrevealed version appears before it in the printed document.
    if (slide.parentNode) {
      slide.parentNode.insertBefore(clonedRevealedSlide, slide.nextSibling);
      slide.parentNode.insertBefore(clonedUnrevealedSlide, slide.nextSibling);
    }

    // Keep references so the clones can be removed after printing.
    clonedSlides = [clonedUnrevealedSlide, clonedRevealedSlide];
  }

  function removeClonedNodesAfterPrint(slide: HTMLElement | null) {
    if (!slide) return;

    // Remove the print clones from the DOM.
    if (clonedSlides && clonedSlides.length > 0) {
      clonedSlides.forEach((clonedSlide) => {
        if (clonedSlide.parentNode) {
          clonedSlide.parentNode.removeChild(clonedSlide);
        }
      });
      clonedSlides = null;
    }
  }

  $effect(() => {
    if (!container) return;

    // Create closured functions for each event to keep the slide reference in all handlers
    const slide = findSlideElement();
    const beforePrintHandler = () => cloneNodeBeforePrint(slide);
    const afterPrintHandler = () => removeClonedNodesAfterPrint(slide);
    const resetQuestionHandler = () => resetQuestion(slide);

    window.addEventListener('beforeprint', beforePrintHandler);
    window.addEventListener('afterprint', afterPrintHandler);
    
    container.addEventListener('click', handleClick);

    // Listen for reset events from the parent quiz.
    container.addEventListener('resetquestion', resetQuestionHandler);

    // Development-only helpers for testing print cloning without opening the print dialog.
    if (import.meta.env.DEV) {
      // Simulate beforeprint and afterprint using the same handlers.
      window.addEventListener('testbeforeprint', beforePrintHandler);
      window.addEventListener('testafterprint', afterPrintHandler);

      // Expose console helpers named testBeforePrint() and testAfterPrint().
      if (!(window as any).testBeforePrint) {
        (window as any).testBeforePrint = () => {
          console.log('🖨️ [DEV] Simulating beforeprint...');
          window.dispatchEvent(new Event('testbeforeprint'));
        };
      }
      
      if (!(window as any).testAfterPrint) {
        (window as any).testAfterPrint = () => {
          console.log('🧹 [DEV] Simulating afterprint...');
          window.dispatchEvent(new Event('testafterprint'));
        };
      }
    }
    
    return () => {
      container.removeEventListener('click', handleClick);
      container.removeEventListener('resetquestion', resetQuestionHandler);
      window.removeEventListener('beforeprint', beforePrintHandler);
      window.removeEventListener('afterprint', afterPrintHandler);

      // Clean up cloned nodes if the component is destroyed while printing.
      if (clonedSlides) {
        clonedSlides.forEach((clonedSlide) => {
          if (clonedSlide.parentNode) {
            clonedSlide.parentNode.removeChild(clonedSlide);
          }
        });
        clonedSlides = null;
      }

      // Remove development-only test listeners when the component is destroyed.
      if (import.meta.env.DEV) {
        window.removeEventListener('testbeforeprint', beforePrintHandler);
        window.removeEventListener('testafterprint', afterPrintHandler);
      }
    }
  });
</script>

<div
  class="question-container"
  class:is-revealed={status === 'revealed'}
  role="group"
  aria-labelledby={promptId}
  bind:this={container}
>
  {@render children?.()}

  <div class="result-box">
    {#if status === 'revealed' && selectedAnswer}
      <div class="result-selected-box">
        <h4 class="result-selected-heading" class:success={selectedAnswer.isCorrect} class:error={!selectedAnswer.isCorrect}>
          {selectedAnswer.isCorrect ? ('✅ ' + (localizedTexts?.correctAnswerLabel || 'Correct Answer!')) : ('❌ ' + (localizedTexts?.incorrectAnswerLabel || 'Incorrect Answer'))}
        </h4>
        
        {#if selectedAnswer.explanation}
          <p class="explanation">{selectedAnswer.explanation}</p>
        {/if}
      </div>
    {/if}

    <!-- Note: We know that you can check the explanations if you check the CSS or print version, which could give away the answers. But since our courses are public, for educational purposes, and don't give any qualifications, we don't need anti-cheat measures. So if you cheat, it's your responsibility -->
    {#if answers.some(ans => ans.explanation) && !hasIdenticalExplanations}
      <details class="explanations">
        <summary class="explanations-summary">{localizedTexts?.printAnswerExplanationsLabel || 'Explanation of each answer'}</summary>
        {#each answers as ans, index}
          <p class="explanation" class:not-available={!ans.explanation}>
            <span class="answer-number">{index + 1})</span><span class="answer-text">{ans.explanation || "*"}</span>
          </p>
        {/each}
        {#if answers.some(ans => !ans.explanation)}
          <p class="explanations-non-available-note not-available">(*) {localizedTexts?.printAnswerNoExplanationLabel || 'No explanation available for this answer'}</p>
        {/if}
      </details>
    {/if}
  </div>
</div>

<style>
  .question-container {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 100%;
    text-align: center;
  }

  /* NOTE: The prompt and the answer cards are slotted static HTML, hence the :global() selectors.
     Some selectors are intentionally long, to override the generic slide content styles. */
  .question-container :global(.question-prompt) {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 100%;
    min-width: 0;
    gap: 1rem;
    margin-bottom: 2rem;
    font-size: 1.5rem;
    font-weight: 500;
    line-height: 1.4;
    color: var(--color-text);
  }

  .question-container :global(:is(.question-prompt, .answer-content) strong) {
    font-weight: 800;
  }

  :global(.markdoc-slide[data-img-count] .slide-content .question-container :is(.question-prompt, .answer-content) :is(p, ul, ol)) {
    margin-block: 0;
  }

  :global(.markdoc-slide[data-img-count] .slide-content .question-container :is(.question-prompt, .answer-content) img:not(.cropped-image, .flag-icon)) {
    display: block;
    height: auto;
    object-fit: contain;
    margin: 0 auto;
  }

  /* Pictograms keep their requested size (capped below); other images keep their aspect ratio. */
  :global(.markdoc-slide[data-img-count] .slide-content .question-container :is(.question-prompt, .answer-content) img:not(.cropped-image, .flag-icon, .arasaac-picto)) {
    width: auto;
  }

  :global(.markdoc-slide[data-img-count] .slide-content .question-container .question-prompt img:not(.cropped-image, .flag-icon)) {
    max-width: min(100%, 22rem);
    max-height: 16rem;
  }

  /* Pictograms are square: cap both sides equally. */
  :global(.markdoc-slide[data-img-count] .slide-content .question-container .question-prompt img.arasaac-picto) {
    max-width: min(100%, 16rem);
  }

  :global(.markdoc-slide[data-img-count] .slide-content .question-container .answer-content img:not(.cropped-image, .flag-icon)) {
    max-width: min(100%, 6rem);
    max-height: 6rem;
  }

  .question-container :global(:is(.question-prompt, .answer-content) .markdoc-columns) {
    margin-block: 0;
  }

  /* Answer cards are narrow: always fit the columns to the available width. */
  .question-container :global(.answer-content .markdoc-columns) {
    width: 100%;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 6rem), 1fr)) !important;
    gap: 0.75rem;
  }

  /* Responsive answer grid. */
  .question-container :global(.buttons) {
    display: grid;
    grid-template-columns: minmax(0, 1fr); /* One column on small screens. */
    gap: 1rem;
    width: 100%;
    margin-bottom: 2rem;
  }

  @media (min-width: 600px) {
    .question-container :global(.buttons) {
      grid-template-columns: repeat(2, minmax(0, 1fr)); /* Two columns on wider screens. */
    }
  }

  @media screen and (max-width: 1000px) {
    :global(html.easy-to-read) .question-container :global(.buttons) {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  /* In Easy Read mode, prompts keep the subtitle size (same as an h3). */
  @media screen {
    :global(html.easy-to-read) .question-container :global(.question-prompt > :is(p, ul, ol)),
    :global(html.easy-to-read) .question-container :global(.question-prompt > :is(p, ul, ol) *) {
      font-size: 3.5rem !important;
    }
  }

  .question-container :global(.answer-btn) {
    position: relative; /* Anchor for the button that covers the card */
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-width: 0;
    background-color: #f1f5f9;
    border: 2px solid #cbd5e1;
    color: #334155;
    border-radius: 0.5rem;
    font-weight: 600;
    transition: all 0.2s ease;
    text-align: center;

    /* Overflow corrections for accessibility */
    padding: clamp(0.85rem, 3vw, 1.2rem) clamp(1.2rem, 4vw, 2rem);
    font-size: clamp(1rem, 3vw, 1.15rem);
    word-break: normal;
    overflow-wrap: break-word;
  }

  .question-container :global(.answer-select) {
    position: absolute;
    inset: -2px; /* Cover the card border too */
    z-index: 1;
    background: transparent;
    border: none;
    border-radius: 0.5rem;
    cursor: pointer;
  }

  .question-container :global(.answer-select:disabled) {
    cursor: default;
  }

  .question-container :global(.answer-select:focus-visible) {
    outline: 3px solid var(--color-secondary);
    outline-offset: 2px;
  }

  .question-container:not(.is-revealed) :global(.answer-btn:hover) {
    background-color: #e2e8f0;
    border-color: #94a3b8;
    transform: translateY(-2px);
  }

  .question-container :global(.answer-number) {
    display: none; /* Hide answer numbers until the question is revealed. */
    font-weight: bold;
    margin-right: 0.5rem;
  }

  .question-container :global(.answer-content) {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    width: 100%;
    min-width: 0;
  }

  .question-container.is-revealed :global(.answer-number) {
    display: inline; /* Show answer numbers after the question is revealed. */
  }

  /* Revealed-state styles. */

  /* NOTE: In order to simplify the CSS and make it more efficient, we use defaults with overrides to avoid extra checks. We first apply styles unselected and incorrect answers, then we override them for both selected incorrect answers and for correct answers. Since we use the same few styles in all cases, this does not add much overhead in terms of extra overrides, while making the CSS selectors way simpler, which is what matters most in terms of performance. */

  /* Incorrect answer, not selected (dimmed by default) */
  .question-container.is-revealed:not(.print-question-clone) :global(.answer-btn) {
    opacity: 0.5;
    background-color: #f8fafc;
  }

  /* Incorrect answer, selected (highlighted in red) */
  .question-container.is-revealed:where(:not(.print-question-clone)) :global(.answer-btn.is-selected) {
    opacity: 1;
    background-color: #fee2e2;
    border-color: #ef4444;
    color: #991b1b;
  }

  /* Correct answer */
  .question-container.is-revealed :global(.answer-btn.is-correct) {
    opacity: 1;
    background-color: #dcfce7;
    border-color: #22c55e;
    color: #166534;
  }

  /* Result box styles */

  /* NOTE: We handle the visibility of the result box with CSS, because we want the explanations to be displayed on print, regardless of whether the question is revealed or not. However, its title and correct answer explanation are controlled by Svelte instead because we never want to display that on print */
  .result-box {
    display: none; /* Hidden by default */
  }
  .question-container.is-revealed .result-box {
    display: block; /* Show when the question is revealed */
  }

  .result-box {
    background: #f8fafc;
    border-left: 4px solid #3b82f6;
    padding: 1.5rem;
    border-radius: 0.5rem;
    width: 100%;
    text-align: left;
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.05);
  }

  .result-selected-heading {
    margin: 0 0 0.5rem 0;
  }

  .result-selected-heading.success { color: #166534; }
  .result-selected-heading.error { color: #991b1b; }

  .explanations .answer-number {
    display: none;
    font-weight: bold;
    margin-right: 0.5rem;
  }

  .question-container.is-revealed .explanations .answer-number {
    display: inline;
  }

  .explanation {
    margin: 0;
    color: #475569;
    line-height: 1.5;
  }

  .explanations {
    margin: 0;
    margin-top: 1rem;
    color: #475569;
    line-height: 1.5;
  }

  .explanations .explanations-summary {
    cursor: pointer;
    color: #1e3a8a;
  }

  .explanations[open] .explanations-summary {
    color: #1e40af;
  }

  .explanations .explanation {
    margin: 0.5rem 0 0 1rem;
  }

  .explanations .not-available {
    color: #64748b;
  }

  /* If the explanation is not available, we remove the bold from the answer number to make it less prominent */
  .explanations .explanation.not-available .answer-number {
    font-weight: normal;
  }

  .explanations-non-available-note {
    margin-top: 0.5rem;
  }

  /* NOTE: We don't control the visibility of the original and cloned slides from CSS here because, since the slides are parent elements, we would need to use the :has() pseudo-class, which is not supported in all browsers yet. Instead, we inject global CSS classes "print-only" and "no-print" via JS to the original and cloned slide elements, so that the CSS style is apply from the top and works on all browsers */
  @media print {
    .question-container :global(.question-prompt > *),
    .question-container :global(.answer-btn) {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    :global(.markdoc-slide[data-img-count] .slide-content .question-container .question-prompt img:not(.cropped-image, .flag-icon)) {
      max-height: 12rem;
    }

    :global(.markdoc-slide[data-img-count] .slide-content .question-container .answer-content img:not(.cropped-image, .flag-icon)) {
      max-height: 4rem;
    }

    /* The global print styles paint every element white: hide the overlay so it does not cover the answer. */
    .question-container :global(.answer-select) {
      display: none;
    }

    /* Add a check mark so the correct answer remains identifiable in print. */
    .question-container.is-revealed :global(.answer-btn.is-correct::after) {
      content: '✅';
      position: absolute;
      top: 0.25rem;
      right: 0.5rem;
    }

    /* Hide the disclosure marker in print. */
    .explanations .explanations-summary::marker {
      content: '';
    }
  }
</style>