<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HeroCarouselSchema } from '@schemas/hero-carousel';
  import {
    clampInterval, getEligibleSlideIndexes, resolveTransition, stepPosition, toLocalIsoDate,
  } from '@core-utils/hero-carousel';

  interface Props extends HeroCarouselSchema {
    children?: Snippet;
    slideCount?: number;
    initialIndex?: number;
    initiallyHidden?: boolean;
    localizedTexts: {
      label: string;
      roleDescription: string;
      slideRoleDescription: string;
      previous: string;
      next: string;
      goTo: string;
      slideLabel: string;
      pause: string;
      play: string;
    };
  }

  const {
    children, localizedTexts, slideCount = 0, initialIndex = 0, initiallyHidden = false,
    transition = 'fade', autoplay = true, interval, height = 'medium',
    showArrows = true, showDots = true, showPause = true, pauseOnHover = true, loop = true, ariaLabel,
  }: Props = $props();

  const TRANSITION_MS = 1100;
  const format = (template: string, ...values: number[]) =>
    template.replace(/{(\d+)}/g, (match, index) => String(values[Number(index)] ?? match));

  let root: HTMLElement;
  let slides: HTMLElement[] = [];
  let cycleStep = 0;
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;

  // These props are fixed for the lifetime of a statically rendered carousel.
  // svelte-ignore state_referenced_locally
  let current = $state(initialIndex);
  // svelte-ignore state_referenced_locally
  let eligible = $state(Array.from({ length: slideCount }, (_, index) => index));
  // svelte-ignore state_referenced_locally
  let isHidden = $state(initiallyHidden);
  let mounted = $state(false);
  let reducedMotion = $state(false);
  let userChoice = $state<boolean | null>(null);
  let hovered = $state(false);
  let focused = $state(false);
  let tabHidden = $state(false);

  const playing = $derived(userChoice ?? (autoplay && !reducedMotion));
  const running = $derived(mounted && playing && !hovered && !focused && !tabHidden && eligible.length > 1);
  const position = $derived(eligible.indexOf(current));

  function syncSlides() {
    slides.forEach((slide, index) => {
      const active = index === current;
      const visibleAt = eligible.indexOf(index);
      slide.hidden = visibleAt < 0;
      slide.classList.toggle('is-active', active);
      slide.inert = !active;
      if (active) slide.removeAttribute('aria-hidden');
      else slide.setAttribute('aria-hidden', 'true');
      slide.setAttribute('aria-roledescription', localizedTexts.slideRoleDescription);
      if (visibleAt >= 0) slide.setAttribute('aria-label', format(localizedTexts.slideLabel, visibleAt + 1, eligible.length));
    });
  }

  function clearTransition() {
    clearTimeout(cleanupTimer);
    slides.forEach((slide) => slide.classList.remove('is-entering', 'is-leaving'));
  }

  function goTo(index: number, direction: 'next' | 'prev') {
    if (index === current || !slides[index]) return;
    clearTransition();
    const entering = slides[index];
    const requested = entering.dataset.transition === 'inherit' ? transition : entering.dataset.transition;
    root.dataset.effect = resolveTransition(entering.dataset.transition, transition, cycleStep, reducedMotion);
    if (requested === 'cycle') cycleStep++;
    root.dataset.direction = direction;
    slides[current]?.classList.add('is-leaving');
    entering.classList.add('is-entering');
    current = index;
    syncSlides();
    cleanupTimer = setTimeout(clearTransition, TRANSITION_MS);
  }

  function move(delta: 1 | -1): boolean {
    const target = stepPosition(eligible.indexOf(current), delta, eligible.length, loop);
    if (target === null) return false;
    goTo(eligible[target], delta > 0 ? 'next' : 'prev');
    return true;
  }

  function toggleAutoplay() {
    const play = !playing;
    if (play) {
      // An explicit request to play wins over the pointer resting on the controls.
      hovered = false;
      if (!loop && position === eligible.length - 1) goTo(eligible[0], 'next');
    }
    userChoice = play;
  }

  function applyDateWindow() {
    const windows = slides.map(({ dataset }) => ({ startDate: dataset.startDate, endDate: dataset.endDate }));
    eligible = getEligibleSlideIndexes(windows, toLocalIsoDate(new Date()));
    // Expired campaigns never resurface: with nothing left to show, the whole banner is hidden.
    isHidden = eligible.length === 0;
    if (eligible.length && !eligible.includes(current)) {
      clearTransition();
      current = eligible[0];
    }
    syncSlides();
  }

  // Swipe support for touch and pen.
  let swipeStart: { x: number; y: number } | null = null;
  function onPointerDown(event: PointerEvent) {
    swipeStart = event.pointerType === 'mouse' ? null : { x: event.clientX, y: event.clientY };
  }
  function onPointerUp(event: PointerEvent) {
    if (!swipeStart) return;
    const dx = event.clientX - swipeStart.x;
    const dy = event.clientY - swipeStart.y;
    swipeStart = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) move(dx < 0 ? 1 : -1);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    // Keep focus inside the carousel when the focused slide is about to become inert.
    if ((event.target as HTMLElement).closest('.hero-slide')) root.focus();
    move(event.key === 'ArrowRight' ? 1 : -1);
  }

  // Keyboard focus pauses rotation, except on the play/pause button itself.
  function onFocusChange(target: EventTarget | null) {
    focused = target instanceof Element && root.contains(target) && !target.closest('.hero-carousel__toggle');
  }

  $effect(() => {
    // Set up once: nothing read here may re-run this effect.
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let isReduced = false;
    const updateMotion = () => {
      const next = motionQuery.matches || document.documentElement.classList.contains('easy-to-read');
      if (next !== isReduced) userChoice = null;
      isReduced = next;
      reducedMotion = next;
    };
    const onVisibility = () => {
      tabHidden = document.hidden;
      if (!document.hidden) applyDateWindow();
    };
    const observer = new MutationObserver(updateMotion);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    motionQuery.addEventListener('change', updateMotion);
    document.addEventListener('visibilitychange', onVisibility);

    queueMicrotask(() => {
      slides = Array.from(root.querySelectorAll<HTMLElement>('.hero-slide'));
      updateMotion();
      tabHidden = document.hidden;
      applyDateWindow();
      mounted = true;
    });

    return () => {
      observer.disconnect();
      motionQuery.removeEventListener('change', updateMotion);
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(cleanupTimer);
    };
  });

  $effect(() => {
    if (!running) return;
    void current; // restart the countdown after every change
    const timer = setTimeout(() => {
      if (!move(1)) userChoice = false;
    }, clampInterval(interval) * 1000);
    return () => clearTimeout(timer);
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  bind:this={root}
  class="hero-carousel hero-carousel--{height}"
  class:hero-carousel--has-controls={eligible.length > 1 && (showArrows || showDots || showPause)}
  role="region"
  aria-roledescription={localizedTexts.roleDescription}
  aria-label={ariaLabel || localizedTexts.label}
  tabindex="-1"
  hidden={isHidden}
  onkeydown={onKeyDown}
  onpointerenter={(event) => { if (pauseOnHover && event.pointerType === 'mouse') hovered = true; }}
  onpointerleave={() => { hovered = false; }}
  onpointerdown={onPointerDown}
  onpointerup={onPointerUp}
  onpointercancel={() => { swipeStart = null; }}
  onfocusin={(event) => onFocusChange(event.target)}
  onfocusout={(event) => onFocusChange(event.relatedTarget)}
>
  {#if eligible.length > 1 && (showArrows || showDots || showPause)}
    <!-- First in the DOM so keyboard users reach the rotation control before the slides. -->
    <div class="hero-carousel__controls no-print">
      {#if showPause}
        <button type="button" class="hero-carousel__button hero-carousel__toggle" onclick={toggleAutoplay}
          aria-label={playing ? localizedTexts.pause : localizedTexts.play}
          title={playing ? localizedTexts.pause : localizedTexts.play}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            {#if playing}<path d="M7 5h3.5v14H7zM13.500 5H17v14h-3.500z" />{:else}<path d="M8 5l11 7-11 7z" />{/if}
          </svg>
        </button>
      {/if}
      {#if showArrows}
        <button type="button" class="hero-carousel__button" onclick={() => move(-1)}
          aria-disabled={!loop && position <= 0} aria-label={localizedTexts.previous} title={localizedTexts.previous}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.4 6.4 14 5l-7 7 7 7 1.4-1.4L9.800 12z" /></svg>
        </button>
      {/if}
      {#if showDots}
        <div class="hero-carousel__dots">
          {#each eligible as index, number (index)}
            <button type="button" class="hero-carousel__dot" aria-current={index === current ? 'true' : undefined}
              aria-label={format(localizedTexts.goTo, number + 1)}
              onclick={() => goTo(index, index > current ? 'next' : 'prev')}></button>
          {/each}
        </div>
      {/if}
      {#if showArrows}
        <button type="button" class="hero-carousel__button" onclick={() => move(1)}
          aria-disabled={!loop && position === eligible.length - 1} aria-label={localizedTexts.next} title={localizedTexts.next}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.6 6.4 10 5l7 7-7 7-1.4-1.4 5.600-5.600z" /></svg>
        </button>
      {/if}
    </div>
  {/if}
  <div class="hero-carousel__viewport" aria-live={running || !mounted ? 'off' : 'polite'}>
    {@render children?.()}
  </div>
</div>
