import type { Locale } from '@languages';
import { localeEnglishNames } from '@languages';
import type { ChatMessage } from '../client.js';

// Strict user prompt for TranslateGemma (with the two required line breaks)
// (see prompt guide here: https://ollama.com/library/translategemma)
// (Note: This prompt is straight from the TranslateGemma documentation, so we cannot really change it without risking the quality of the translation, since the model was trained with this prompt in mind.)

export function strictMessages(text: string, source: Locale, target: Locale): ChatMessage[] {
  const sourceName = localeEnglishNames[source];
  const targetName = localeEnglishNames[target];
  return [{
    role: 'user',
    content: `You are a professional ${sourceName} (${source}) to ${targetName} (${target}) translator. Your goal is to accurately convey the meaning and nuances of the original ${sourceName} text while adhering to ${targetName} grammar, vocabulary, and cultural sensitivities. Produce only the ${targetName} translation, without any additional explanations or commentary. Please translate the following ${sourceName} text into ${targetName}:


${text}`,
  }];
}
