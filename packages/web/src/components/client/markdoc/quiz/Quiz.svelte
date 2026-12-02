<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    children?: Snippet;
  }
  let { children }: Props = $props();

  // Quiz state is managed with Svelte 5.
  let score = $state(0);
  let totalAnswered = $state(0);

  // Reference to the quiz wrapper element.
  let wrapper: HTMLElement;

  // Add event listeners when the component mounts.
  $effect(() => {
    if (!wrapper) return;

    // Handle the typed custom event.
    const handleQuizAnswer = (event: Event) => {
      // Cast the generic event to its custom event type.
      const customEvent = event as CustomEvent<{ isCorrect: boolean }>;
      
      totalAnswered++;
      if (customEvent.detail.isCorrect) score++;

      // Notify the results component that the score changed.
      wrapper.querySelectorAll('.quiz-results-container').forEach(el => {
        el.dispatchEvent(new CustomEvent('scorechanged', {
          detail: { score, total: totalAnswered }
        }));
      });
    };

    // Respond to score requests through the supplied callback.
    const handleRequestScore = (event: Event) => {
      const customEvent = event as CustomEvent<{ callback: (s: number, t: number) => void }>;
      customEvent.detail.callback(score, totalAnswered);
    };

    // Reset the quiz state.
    const handleResetQuiz = () => {
      score = 0;
      totalAnswered = 0;
      
      // Notify every question to reset its state.
      wrapper.querySelectorAll('.question-container').forEach(el => {
        el.dispatchEvent(new Event('resetquestion'));
      });
      
      // Clear the displayed results.
      wrapper.querySelectorAll('.quiz-results-container').forEach(el => {
        el.dispatchEvent(new CustomEvent('scorechanged', { detail: { score: 0, total: 0 } }));
      });
    };

    // Listen for events bubbling up from question components.
    wrapper.addEventListener('quizanswer', handleQuizAnswer);
    wrapper.addEventListener('requestscore', handleRequestScore);
    wrapper.addEventListener('resetquiz', handleResetQuiz);

    // Remove listeners when the component is destroyed.
    return () => {
      wrapper.removeEventListener('quizanswer', handleQuizAnswer);
      wrapper.removeEventListener('requestscore', handleRequestScore);
      wrapper.removeEventListener('resetquiz', handleResetQuiz);
    };
  });
</script>

<div class="quiz-wrapper" bind:this={wrapper}>
  <div class="quiz-content">
    {@render children?.()}
  </div>
</div>

<style>
  .quiz-wrapper {
    width: 100%;
    min-width: 0;
    margin: 2rem 0;
  }
</style>