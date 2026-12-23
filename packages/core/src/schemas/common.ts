/**
 * Simple schemas for Markdoc tag attributes of common components that can be used anywhere,
 * and do not require any special configuration to warrant making a separate file just for their definition.
 */

export type FlagSchema = {
  /**
   * The country code: 'eu', 'es', etc.
   * You can find a list of supported country codes here: https://icon-sets.iconify.design/circle-flags/
   */
  country: string;
};

export type YouTubeVideoSchema = {
  /**
   * The unique identifier (ID) for the YouTube video (e.g., 'dQw4w9WgXcQ'). The ID can be found at the end of the URL of the video.
   */
  videoId: string;
  /**
   * The title of the YouTube video for accessibility purposes.
   */
  title?: string;
}

export type DecisionButtonSchema = {
  /**
   * The number of the slide to jump to when the button is clicked (e.g., 3).
   */
  targetSlide: number;
};

export type TextInputSchema = {
  /**
   * Accessible name identifying the answer when the slide contains multiple inputs.
   */
  label?: string;
  /**
   * Maximum number of characters allowed for feedback (default: 500).
   */
  maxCharacters?: number;
};

export type ActivitySchema = {
  /**
   * English instructions for evaluating all responses in the activity together.
   */
  contextForAI: string;
};

export type BibliographySchema = {
  /**
   * Plain-text heading. Defaults to a localized heading.
   */
  title?: string;
};
