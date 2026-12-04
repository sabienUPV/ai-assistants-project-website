<script lang="ts">
  import type { Snippet } from "svelte";

  // En Svelte 5, las propiedades (props) se reciben con $props()
  interface Props {
    children?: Snippet;
    localizedTexts?: {
      prevText?: string;
      nextText?: string;
      prevAriaLabel?: string;
      nextAriaLabel?: string;
      numberInputLabel?: string;
      fullscreenEnterLabel?: string;
      fullscreenExitLabel?: string;
    };
  }
  const { children, localizedTexts } : Props = $props();

  // El estado interno para saber en qué diapositiva estamos (Svelte 5 usa $state)
  let currentIndex = $state(0);
  let slidesCount = $state(0);

  let isCurrentSlideLocked = $state(false);
  let isNavHidden = $state(false);

  // Referencia al contenedor HTML
  let container: HTMLElement;

  // Flag para no volver a leer la URL en cada recálculo del $effect
  let isUrlInitialized = false; 

  // Función centralizada para cambiar de diapositiva de forma segura
  function jumpToSlide(index: number, updateUrl: boolean = true) {
    if (slidesCount === 0 || index === currentIndex) return;
    
    // Clamp entre 0 y slidesCount - 1
    let targetIndex = Math.max(0, Math.min(index, slidesCount - 1));

    if (targetIndex > currentIndex) {
      if (isCurrentSlideLocked) {
        // Si la diapositiva actual está bloqueada, no podemos avanzar, así que nos quedamos en la misma diapositiva.
        // Podemos hacer early return para evitar recalcular el DOM y actualizar la URL innecesariamente.
        return;
      }

      // Buscamos si hay alguna diapositiva bloqueada entre currentIndex y targetIndex
      const firstLockedIndex = getFirstLockedSlideIndex(currentIndex, targetIndex);
      if (firstLockedIndex !== null) {
        // Bloquea avanzar más allá de la primera slide bloqueada encontrada
        targetIndex = firstLockedIndex;
      }
    }

    currentIndex = targetIndex;

    // Actualizamos la URL silenciosamente (usamos índice basado en 1 para que la URL sea más humana, ej: ?slide=2)
    if (updateUrl && typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('slide', (currentIndex + 1).toString());
      // replaceState no llena el historial, así no rompemos el botón de "Atrás" del navegador
      window.history.replaceState(null, '', url);
    }
  }

  // Función que lee el DOM para encontrar la primera diapositiva bloqueada entre dos índices
  function getFirstLockedSlideIndex(fromIndex: number, toIndex: number): number | null {
    if (!container || toIndex <= fromIndex) return null;
    const slides = container.querySelectorAll('.markdoc-slide');
    const limit = Math.min(toIndex, slides.length - 1);

    for (let i = fromIndex + 1; i <= limit; i++) {
      if ((slides[i] as HTMLElement)?.dataset.locked === 'true') {
        return i;
      }
    }
    return null;
  }

  // Función que lee el DOM para saber si la diapositiva actual está bloqueada
  function checkSlideState() {
    if (!container || slidesCount === 0) return;
    const slides = container.querySelectorAll('.markdoc-slide');
    const currentSlide = slides[currentIndex] as HTMLElement;
    updateSlideState(currentSlide);
  }

  function updateSlideState(currentSlide: HTMLElement | null) {
    isCurrentSlideLocked = currentSlide?.dataset.locked === 'true';
    isNavHidden = currentSlide?.dataset.hideNav === 'true';
  }

  // Escuchamos la petición de viajar a una diapositiva concreta
  const handleGoToSlide = (e: Event) => {
    const customEvent = e as CustomEvent<{ index: number }>;
    jumpToSlide(customEvent.detail.index); // El effect de debajo debería activarse al cambiar currentIndex y actualizar la visibilidad de las slides
  };

  // Manejador para el input numérico manual
  const handleManualInput = (e: Event) => {
    const target = e.currentTarget as HTMLInputElement;
    const parsedIndex = parseInt(target.value, 10);
    const targetIndex = isFinite(parsedIndex) ? parsedIndex - 1 : -1; // Restamos 1 porque el usuario inserta un número [1..n] y currentIndex es [0..n-1]

    // Nota: No tenemos que comprobar si se pasa del límite por arriba aquí, porque jumpToSlide ya hace el clamp.
    if (targetIndex >= 0) {
      jumpToSlide(targetIndex);
    }
    
    // Forzamos que el input se actualice visualmente si el usuario intentó poner un número fuera de los límites,
    // o si puso un número en formato extraño pero válido (ej. "1.0", "01") para normalizarlo
    const currentIndexTextForInput = (currentIndex + 1).toString();
    if (target.value !== currentIndexTextForInput) {
      target.value = currentIndexTextForInput;
    }
  };

  // Se ejecuta cuando el componente se monta en el navegador
  $effect(() => {
    if (!container) return;
    
    // Buscamos todas las diapositivas estáticas generadas por Astro
    const slides = container.querySelectorAll('.markdoc-slide');
    slidesCount = slides.length;

    // Leemos la URL solo la primera vez que se monta el componente
    if (!isUrlInitialized) {
      const params = new URLSearchParams(window.location.search);
      const slideParam = params.get('slide');
      if (slideParam) {
        const parsed = parseInt(slideParam, 10);
        if (!isNaN(parsed)) {
          // Restamos 1 porque el usuario inserta un número [1..n] y currentIndex es [0..n-1]
          // Pasamos updateUrl=false para no hacer un replaceState redundante en la carga inicial
          jumpToSlide(parsed - 1, false);
        }
      }
      isUrlInitialized = true;
    }

    // Lógica de visibilidad puramente DOM
    slides.forEach((slide, index) => {
      const el = slide as HTMLElement;
      if (index === currentIndex) {
        el.classList.add('slide-visible');
        el.classList.remove('slide-hidden');
        updateSlideState(el); // Update slide state (e.g. lock status, show/hide navigation) for the current slide to the initial value
      } else {
        el.classList.add('slide-hidden');
        el.classList.remove('slide-visible');
      }
    });

    // Añadimos un listener para escuchar los eventos de respuesta del Quiz
    // y actualizar el estado de bloqueo de la diapositiva actual cuando el usuario responde
    container.addEventListener('slidestatechanged', checkSlideState);

    // También escuchamos un evento personalizado para avanzar a la siguiente diapositiva
    // (nos sirve para que la portada del Quiz (QuizCover) pueda avanzar cuando el usuario pulsa "Play")
    container.addEventListener('requestnextslide', next);

    // Escuchamos un evento personalizado para ir a una diapositiva concreta
    // (nos sirve para que el QuizResults pueda volver a la portada del Quiz cuando el usuario pulsa "Jugar otra vez")
    container.addEventListener('gotoslide', handleGoToSlide);
    
    // Limpieza de los listeners al desmontar el componente
    // (muy importante para evitar memory leaks)
    return () => {
      container.removeEventListener('slidestatechanged', checkSlideState);
      container.removeEventListener('requestnextslide', next);
      container.removeEventListener('gotoslide', handleGoToSlide);
    };
  });

  function next() { jumpToSlide(currentIndex + 1); }
  function prev() { jumpToSlide(currentIndex - 1); }

  // Pantalla completa: API nativa con fallback por clase CSS (iOS Safari, iframes restringidos...)
  let isFullscreen = $state(false);
  let isCssFullscreen = $state(false);
  let wrapperEl: HTMLElement;

  async function toggleFullscreen() {
    if (isFullscreen) {
      await exitFullscreen();
      return;
    }
    try {
      if (!wrapperEl.requestFullscreen) throw new Error('Fullscreen API not available');
      await wrapperEl.requestFullscreen();
    } catch {
      isCssFullscreen = true;
      isFullscreen = true;
    }
  }

  async function exitFullscreen() {
    isCssFullscreen = false;
    isFullscreen = false;
    if (document.fullscreenElement) {
      try { await document.exitFullscreen(); } catch { /* ya no estamos en pantalla completa */ }
    }
  }

  $effect(() => {
    const onFullscreenChange = () => {
      // Si hay fallback CSS activo, mantenemos el estado
      isFullscreen = document.fullscreenElement === wrapperEl || isCssFullscreen;
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  });

  // Presentation auto-fit: in standard fullscreen (not easy-to-read), step --presentation-scale
  // down until the active slide fits without vertical scrolling.
  const MIN_PRESENTATION_SCALE = 0.72;
  const PRESENTATION_SCALE_STEP = 0.04;
  const spacedColumns = new Set<HTMLElement>();

  function clearSlideSpacing() {
    for (const column of spacedColumns) {
      column.style.removeProperty('--slide-extra-spacing');
      column.classList.remove('slide-spaced-list');
    }
    spacedColumns.clear();
  }

  function spaceTextAlongsideImages() {
    const slide = container.querySelector('.slide-visible');
    if (!slide) return;

    for (const columns of slide.querySelectorAll<HTMLElement>('.markdoc-columns')) {
      const children = Array.from(columns.children);
      if (children.length !== 2) continue;
      const [first, second] = children;
      if (!(first instanceof HTMLElement) || !(second instanceof HTMLElement)
        || !first.classList.contains('markdoc-column') || !second.classList.contains('markdoc-column')) continue;
      const imageColumn = first.querySelector('img') && !second.querySelector('img') ? first
        : second.querySelector('img') && !first.querySelector('img') ? second : null;
      if (!imageColumn) continue;
      const textColumn = imageColumn === first ? second : first;
      const imageRect = imageColumn.getBoundingClientRect();
      const textRect = textColumn.getBoundingClientRect();
      if (imageRect.right > textRect.left && textRect.right > imageRect.left) continue;

      const blocks = Array.from(textColumn.children);
      let gaps = 0;
      let isList = false;
      if (blocks.length > 1 && blocks.every((block) => block.tagName === 'P')) {
        gaps = blocks.length - 1;
      } else if (blocks.length === 1 && (blocks[0].tagName === 'UL' || blocks[0].tagName === 'OL')
        && !blocks[0].querySelector('p, ul, ol')) {
        gaps = blocks[0].children.length - 1;
        isList = true;
      }
      if (gaps <= 0) continue;

      // Only use space already occupied by the taller image column.
      const extraSpacing = Math.min(24, Math.max(0, (imageRect.height - textRect.height) / gaps));
      if (extraSpacing > 0) {
        textColumn.style.setProperty('--slide-extra-spacing', `${extraSpacing}px`);
        if (isList) textColumn.classList.add('slide-spaced-list');
        spacedColumns.add(textColumn);
      }
    }
  }

  function updateSlideLayout() {
    if (!wrapperEl || !container) return;
    clearSlideSpacing();
    wrapperEl.style.removeProperty('--presentation-scale');
    const isPresentation = isFullscreen && !document.documentElement.classList.contains('easy-to-read');

    // Bounded loop: each step forces one synchronous layout, at most ~8 times
    if (isPresentation) {
      let scale = 1;
      while (container.scrollHeight > container.clientHeight + 1 && scale > MIN_PRESENTATION_SCALE) {
        scale = Math.max(MIN_PRESENTATION_SCALE, Math.round((scale - PRESENTATION_SCALE_STEP) * 100) / 100);
        wrapperEl.style.setProperty('--presentation-scale', scale.toString());
      }
    }
    spaceTextAlongsideImages();
  }

  $effect(() => {
    // Re-run whenever the slide or fullscreen state changes
    void currentIndex;
    void isFullscreen;
    if (!wrapperEl || !container) return;

    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateSlideLayout);
    };

    schedule();
    // Ignore content-driven height changes outside fullscreen to avoid feedback loops.
    let previousWidth = 0;
    let previousHeight = 0;
    const resizeObserver = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = container;
      if (clientWidth !== previousWidth || (isFullscreen && clientHeight !== previousHeight)) {
        previousWidth = clientWidth;
        previousHeight = clientHeight;
        schedule();
      }
    });
    resizeObserver.observe(container);
    const classObserver = new MutationObserver(schedule);
    classObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    container.addEventListener('slidestatechanged', schedule);
    container.addEventListener('load', schedule, true);
    document.fonts.addEventListener('loadingdone', schedule);

    return () => {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      classObserver.disconnect();
      container.removeEventListener('slidestatechanged', schedule);
      container.removeEventListener('load', schedule, true);
      document.fonts.removeEventListener('loadingdone', schedule);
      clearSlideSpacing();
      wrapperEl?.style.removeProperty('--presentation-scale');
    };
  });

  // Bloquea el scroll de la página mientras el fallback CSS está activo
  $effect(() => {
    if (!isCssFullscreen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  });

  function isEditableTarget(target: EventTarget | null) {
    const el = target as HTMLElement | null;
    if (!el || !el.tagName) return false;
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    // Solo actuamos en pantalla completa o si el foco está dentro del slideshow
    if (!isFullscreen && !wrapperEl?.contains(document.activeElement)) return;
    if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;

    switch (e.key) {
      case 'ArrowRight':
        if (!isCurrentSlideLocked && currentIndex < slidesCount - 1) next();
        e.preventDefault();
        break;
      case 'ArrowLeft':
        prev();
        e.preventDefault();
        break;
      case 'Escape':
        if (isFullscreen) {
          exitFullscreen();
          e.preventDefault();
        }
        break;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#snippet fullscreenButton(extraClass: string)}
  {@const label = isFullscreen
    ? (localizedTexts?.fullscreenExitLabel || 'Exit fullscreen')
    : (localizedTexts?.fullscreenEnterLabel || 'Fullscreen')}
  <button
    type="button"
    class="fullscreen-btn {extraClass}"
    onclick={toggleFullscreen}
    aria-label={label}
    aria-pressed={isFullscreen}
    title={label}
  >
    <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {#if isFullscreen}
        <path d="M9 3v4a2 2 0 0 1-2 2H3M21 9h-4a2 2 0 0 1-2-2V3M3 15h4a2 2 0 0 1 2 2v4M15 21v-4a2 2 0 0 1 2-2h4" />
      {:else}
        <path d="M3 9V5a2 2 0 0 1 2-2h4M15 3h4a2 2 0 0 1 2 2v4M21 15v4a2 2 0 0 1-2 2h-4M9 21H5a2 2 0 0 1-2-2v-4" />
      {/if}
    </svg>
  </button>
{/snippet}

<div class="slideshow-wrapper" class:is-css-fullscreen={isCssFullscreen} bind:this={wrapperEl}>
  <!-- Contenedor estático: Astro vuelca el HTML aquí -->
  <div class="slideshow-content" bind:this={container}>
    {@render children?.()}
  </div>

  {#if slidesCount > 0 && isNavHidden}
    {@render fullscreenButton('floating')}
  {/if}

  {#if slidesCount > 0 && !isNavHidden}
    <div class="navigation">
      <button 
        onclick={prev} 
        disabled={currentIndex === 0} 
        class="nav-btn"
        aria-label={localizedTexts?.prevAriaLabel || 'Previous slide'}
      >
        &larr; {localizedTexts?.prevText || 'Previous'}
      </button>

      <div class="counter" aria-live="polite">
        <input 
          type="number" 
          class="slide-input" 
          value={currentIndex + 1} 
          min="1" 
          max={slidesCount} 
          onchange={handleManualInput}
          aria-label={localizedTexts?.numberInputLabel || 'Jump to slide number'}
        /> 
        / {slidesCount}
        {@render fullscreenButton('')}
      </div>

      <button 
        onclick={next}
        disabled={currentIndex >= slidesCount - 1 || isCurrentSlideLocked}
        class="nav-btn"
        aria-label={localizedTexts?.nextAriaLabel || 'Next slide'}
      >
        {localizedTexts?.nextText || 'Next'} &rarr;
      </button>
    </div>
  {/if}
</div>

<style lang="scss">
  /* Animación de entrada para que la transición entre slides HTML no sea tan seca */
  @keyframes fadeIn {
    from { opacity: 0; transform: translateY(10px); }
    to { opacity: 1; transform: translateY(0); }
  }

  /* NOTE: We are using CSS classes instead of injecting inline styles so that child components can override them
  (e.g., Question.svelte needs to show hidden slides in print, so if we had inline styles, those would override the child's styles and keep them hidden) */
  /* Note 2: The :global keyword here tells Svelte to trust us that .slide-hidden and .slide-visible will be there even if it can't notice because we are injecting that class via JS */
  /* Reference: https://svelte.dev/docs/svelte/compiler-warnings#css_unused_selector */
  @media screen {
    :global(.slide-hidden) {
      display: none;
    }
    :global(.slide-visible) {
      display: block;
      animation: fadeIn 0.3s ease-in-out;
    }
  }

  /* Integrado con tu sistema de diseño y las reglas de accesibilidad */
  .slideshow-wrapper {
    border: 2px solid #e5e7eb;
    border-radius: 12px;
    background-color: #ffffff;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.05);
    overflow: hidden;
    margin: 2rem 0;
    display: flex;
    flex-direction: column;
  }

  .slideshow-content {
    /* Altura mínima para que los botones de navegación no salten al cambiar de slide */
    min-height: 400px;
    padding: 2rem;
    position: relative;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    place-items: center;

    font-size: 1.25rem;
    line-height: 1.6;
    color: var(--color-text);
  }

  .navigation {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 1rem 1.5rem;
    background-color: #f9fafb;
    border-top: 1px solid #e5e7eb;
  }

  .nav-btn {
    background-color: var(--color-secondary);
    color: white;
    border: none;
    padding: 0.75rem 1.5rem;
    border-radius: 6px;
    font-size: 1.1rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.2s, opacity 0.2s;
    /* Botones grandes para facilitar el clic (Accesibilidad) */
    min-width: 130px;
    white-space: nowrap;
  }

  .nav-btn:hover:not(:disabled) {
    background-color: var(--color-dark-blue);
  }

  .nav-btn:disabled {
    background-color: var(--color-logo-dark-grey);
    opacity: 0.5;
    cursor: not-allowed;
  }

  .counter {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.3rem;
    font-size: 1.2rem;
    font-weight: bold;
    color: var(--color-logo-dark-grey);
    padding-inline: 1rem;
    white-space: nowrap;
  }

  /* Estilos para que el input parezca texto normal hasta que interactúas con él */
  .slide-input {
    font-family: inherit;
    width: 4ch;
    text-align: right;
    font-size: 1.2rem;
    font-weight: bold;
    color: var(--color-logo-dark-grey);
    background-color: transparent;
    border: 2px solid #cbd5e1;
    border-radius: 6px;
    padding: 0.2rem;
    transition: all 0.2s ease;
  }

  .slide-input:hover, .slide-input:focus {
    background-color: white;
    outline: none;
  }

  .fullscreen-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-inline-start: 0.5rem;
    padding: 0.4rem;
    background: transparent;
    color: var(--color-logo-dark-grey);
    border: 2px solid #cbd5e1;
    border-radius: 6px;
    cursor: pointer;
    transition: background-color 0.2s;
  }

  .fullscreen-btn:hover, .fullscreen-btn:focus-visible {
    background-color: white;
  }

  /* Botón accesible incluso cuando la navegación está oculta (portada/cierre) */
  .fullscreen-btn.floating {
    position: absolute;
    top: 0.75rem;
    right: 0.75rem;
    z-index: 2;
    margin: 0;
    background-color: rgba(255, 255, 255, 0.85);
  }

  .slideshow-wrapper {
    position: relative;
  }

  /* --- PANTALLA COMPLETA --- */
  @mixin fullscreen-layout {
    width: 100vw;
    height: 100dvh;
    margin: 0;
    border-radius: 0;
    border: none;
    box-shadow: none;
    background-color: #ffffff;

    .slideshow-content {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      align-items: stretch;
    }
  }

  .slideshow-wrapper:fullscreen {
    @include fullscreen-layout;
  }

  .slideshow-wrapper.is-css-fullscreen {
    @include fullscreen-layout;
    position: fixed;
    inset: 0;
    z-index: 9999;
  }

  /* --- RESPONSIVE MOBILE --- */

  /*
  NOTE: We use a mixin from SASS here to avoid repeating the same styles for mobile both easy to read and normal modes
  (because easy-to-read mode has bigger font sizes, we need to switch to mobile layout earlier -at a higher width- than normal mode)
  */
  @mixin mobile-layout {
    .slideshow-content {
      padding: 1rem;
    }

    .navigation {
      flex-direction: column;
      gap: 1rem; /* Añade espacio entre los elementos apilados */
      padding: 1.5rem;
    }

    .nav-btn {
      width: 100%; /* Hace que los botones ocupen todo el ancho */
      min-width: 0; /* Anula el tope de 130px que estaba rompiendo el grid */
    }

    /* Opcional: Forzamos al contador a irse a la primera posición arriba del todo, 
       así los dos botones se quedan juntos abajo. */
    .counter {
      order: -1; 
      padding-inline: 0;
      margin-bottom: 0.5rem;
    }
  }

  @media (max-width: 550px) {
    @include mobile-layout;
  }

  :global(html.easy-to-read) {
    @media (max-width: 950px) {
      @include mobile-layout;
    }
  }

  @media screen {
    @media (min-width: 650px) {
      .slideshow-wrapper {
        :global(.markdoc-columns:has(> .markdoc-column:nth-child(2):last-child):has(> .markdoc-column:first-child img):not(:has(> .markdoc-column:last-child img))) {
          grid-template-columns: auto fit-content(55ch);
        }

        :global(.markdoc-columns:has(> .markdoc-column:nth-child(2):last-child):not(:has(> .markdoc-column:first-child img)):has(> .markdoc-column:last-child img)) {
          grid-template-columns: fit-content(55ch) auto;
        }
      }
    }

    .slideshow-wrapper {
      :global(.markdoc-column) {
        row-gap: var(--slide-extra-spacing, 0px);
      }

      :global(.markdoc-column.slide-spaced-list > :is(ul, ol):only-child) {
        display: flex;
        flex-direction: column;
        row-gap: var(--slide-extra-spacing, 0px);
      }
    }

    .slideshow-wrapper:is(:fullscreen, .is-css-fullscreen) {
      /* Set by updateSlideLayout(); stays 1 in easy-to-read mode */
      --ps: var(--presentation-scale, 1);
      --fs-body: clamp(1.4rem, 2.5vw, 2.35rem);
      --fs-title: clamp(2rem, 3.5vw, 3.5rem);
      --slide-columns-gap: clamp(1rem, 2.5vw, 2.5rem);

      .slideshow-content {
        padding: clamp(1rem, 3dvh, 2.5rem) clamp(1rem, 3vw, 3rem);
        font-size: calc(var(--fs-body) * var(--ps));
        line-height: 1.6;
      }

      :global(.markdoc-slide) {
        --slide-image-height: calc(min(65dvh, max(30dvh, calc(100dvh - 19rem))) * var(--ps));
        --slide-image-width: calc(65dvh * var(--ps));
      }

      :global(.markdoc-slide[data-img-count="2"]) {
        --slide-image-height: calc(30dvh * var(--ps));
        --slide-image-width: calc(45dvh * var(--ps));
      }

      :global(.markdoc-slide:not([data-img-count="0"]):not([data-img-count="1"]):not([data-img-count="2"])) {
        --slide-image-height: calc(21dvh * var(--ps));
        --slide-image-width: calc(35dvh * var(--ps));
      }

      :global(.slide-title) {
        font-size: calc(var(--fs-title) * var(--ps));
        margin-bottom: calc(clamp(1rem, 2.5dvh, 2rem) * var(--ps));
      }

      :global(.slide-content :is(p, li)) {
        font-size: calc(var(--fs-body) * var(--ps));
      }

      :global(.slide-content :is(h1, h2, h3)) {
        font-size: calc(clamp(1.5rem, 2.8vw, 2.5rem) * var(--ps));
        line-height: 1.25;
      }

      :global(.slide-content :is(p, ul, ol)) {
        margin-bottom: calc(clamp(1.25rem, 2.8dvh, 2.25rem) * var(--ps));
      }

      :global(.slide-content li) {
        margin-bottom: calc(clamp(0.75rem, 1.8dvh, 1.4rem) * var(--ps));
      }

      /* Evita que el último párrafo añada espacio vacío abajo y dispare scroll innecesario */
      :global(.slide-content :is(p, ul, ol, li):last-child) {
        margin-bottom: 0;
      }

      :global(.markdoc-columns) {
        gap: var(--slide-columns-gap);
        margin-block: clamp(0.5rem, 1.5dvh, 1.25rem);
      }

      :global(.markdoc-column) {
        --slide-image-height: min(45dvh, var(--column-image-height, 45dvh));
        --slide-image-width: 45dvh;
      }

      :global(.markdoc-slide[data-img-count="2"] .markdoc-column) {
        --column-image-height: 25dvh;
      }

      :global(.markdoc-slide:not([data-img-count="0"]):not([data-img-count="1"]):not([data-img-count="2"]) .markdoc-column) {
        --column-image-height: 21dvh;
      }

      :global(.markdoc-slide[data-img-count] .slide-content img:not(.cropped-image, .question-image, .answer-image)) {
        width: min(100%, var(--slide-image-width));
        max-width: min(100%, var(--slide-image-width));
        max-height: var(--slide-image-height);
        object-fit: contain;
        margin-block: clamp(0.25rem, 1dvh, 0.75rem);
      }

      :global(.markdoc-slide .slide-content .crop-wrapper) {
        max-width: min(100%, var(--slide-image-width), calc(var(--slide-image-height) * var(--image-aspect-ratio))) !important;
        margin-block: clamp(0.25rem, 1dvh, 0.75rem);
      }

      :global(.flashcard) {
        --slide-image-height: 30dvh;
        --slide-image-width: 30dvh;
        padding: clamp(1rem, 2dvh, 2rem);
        gap: clamp(0.5rem, 1.5dvh, 1.25rem);
        margin-block: 0;
      }

      :global(.flashcard-content) {
        font-size: clamp(1.35rem, 2.3vw, 2.15rem);
      }

      :global(.question-title) {
        font-size: clamp(1.5rem, 2.5vw, 2.5rem);
      }

      :global(.question-prompt) {
        gap: clamp(0.5rem, 1.5dvh, 1rem);
        margin-bottom: clamp(0.75rem, 2dvh, 1.5rem);
      }

      :global(.markdoc-slide[data-img-count] .slide-content .question-container .question-image) {
        width: min(100%, 25dvh);
        max-width: min(100%, 45dvh);
        max-height: 42dvh;
      }

      :global(.buttons) {
        gap: clamp(0.5rem, 1.5dvh, 1.25rem);
        margin-bottom: clamp(0.75rem, 2dvh, 1.5rem);
      }

      :global(.question-container:not(.is-revealed) .buttons) {
        margin-bottom: 0;
      }

      :global(.answer-btn) {
        font-size: clamp(1.2rem, 2vw, 1.8rem);
        padding: clamp(0.6rem, 1.5dvh, 1.2rem) clamp(1rem, 2vw, 2rem);
      }

      :global(.markdoc-slide[data-img-count] .slide-content .question-container .answer-image) {
        max-width: min(100%, 14dvh);
        max-height: 14dvh;
      }

      :global(.quiz-results-container) {
        gap: clamp(1rem, 2.5dvh, 2rem);
        padding: clamp(1rem, 2.5dvh, 2rem);
        font-size: clamp(1.25rem, 2.2vw, 2rem);
      }

      :global(.restart-btn) {
        font-size: clamp(1.25rem, 2vw, 1.8rem);
      }
    }

    /* Standard presentation mode: larger ceiling so light slides look big; auto-fit scales dense ones down */
    :global(html:not(.easy-to-read)) .slideshow-wrapper:is(:fullscreen, .is-css-fullscreen) {
      --fs-body: clamp(1.5rem, 3vw, 3rem);
      --fs-title: clamp(2.25rem, 4vw, 4.25rem);
    }

    :global(html.easy-to-read) .slideshow-wrapper:is(:fullscreen, .is-css-fullscreen) {
      .slideshow-content {
        padding-block: clamp(0.75rem, 2dvh, 1.5rem);
      }

      :global(.slide-content :is(p, ul, ol)) {
        margin-bottom: clamp(1.5rem, 3.5dvh, 2.75rem);
      }

      :global(.slide-content li) {
        margin-bottom: clamp(0.9rem, 2.2dvh, 1.75rem);
      }

      :global(.slide-content :is(p, ul, ol, li):last-child) {
        margin-bottom: 0;
      }
    }
  }

  @media print {
    .navigation, .fullscreen-btn {
      display: none; /* Oculta la navegación al imprimir */
    }

    .slideshow-wrapper, .slideshow-wrapper.is-css-fullscreen {
      border: none; /* Quita el borde al imprimir */
      box-shadow: none; /* Quita la sombra al imprimir */
      position: static;
      width: auto;
      height: auto;
    }

    .slideshow-content {
      overflow: visible;
      display: block;
      gap: 0;
    }
  }
</style>