export interface OrderGameItem {
  text: string;
}

export interface MatchingGamePair {
  leftText: string;
  rightText: string;

  // Optional: to pass the path to images or icons in the future
  leftImage?: string; 
  rightImage?: string;
}