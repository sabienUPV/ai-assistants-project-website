export const heroTransitionValues = ['fade', 'slide', 'zoom', 'wipe', 'cycle', 'blinds', 'tiles'] as const;
export const heroSlideTransitionValues = ['inherit', 'fade', 'slide', 'zoom', 'wipe', 'blinds', 'tiles'] as const;
export const heroHeightValues = ['compact', 'medium', 'tall', 'auto'] as const;
export const heroVariantValues = ['content', 'image'] as const;
export const heroImageFitValues = ['cover', 'contain'] as const;
// 'auto' resolves to 'medium' for content slides and 'none' for image slides.
export const heroOverlayValues = ['auto', 'none', 'subtle', 'medium', 'strong'] as const;
export const heroLogoAnimationValues = ['none', 'zoom', 'fade-up'] as const;
export const heroAlignValues = ['left', 'center', 'right'] as const;
export const heroCtaVariantValues = ['primary', 'outline'] as const;

export type HeroCarouselSchema = {
  transition?: typeof heroTransitionValues[number];
  autoplay?: boolean;
  interval?: number;
  height?: typeof heroHeightValues[number];
  showArrows?: boolean;
  showDots?: boolean;
  showPause?: boolean;
  pauseOnHover?: boolean;
  loop?: boolean;
  ariaLabel?: string;
};

export type HeroSlideSchema = {
  variant?: typeof heroVariantValues[number];
  image: string;
  imageAlt: string;
  imageFit?: typeof heroImageFitValues[number];
  backgroundColor?: string;
  overlay?: typeof heroOverlayValues[number];
  logo?: string;
  logoAlt?: string;
  logoAnimation?: typeof heroLogoAnimationValues[number];
  eyebrow?: string;
  title?: string;
  subtitle?: string;
  align?: typeof heroAlignValues[number];
  ctaLabel?: string;
  ctaHref?: string;
  ctaVariant?: typeof heroCtaVariantValues[number];
  secondaryCtaLabel?: string;
  secondaryCtaHref?: string;
  transition?: typeof heroSlideTransitionValues[number];
  kenBurns?: boolean;
  enabled?: boolean;
  startDate?: string;
  endDate?: string;
};
