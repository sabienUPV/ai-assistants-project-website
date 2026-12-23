export type Answer = {
  isCorrect: boolean;
  explanation?: string;
}

/** Data collected from the nested answer tags of a question at build time. */
export type Question = {
  answers: Answer[];
}
