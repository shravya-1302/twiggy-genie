/**
 * Detects Hindi/Hinglish messages so Genie can reply in Hinglish (bonus feature).
 * Both Roman-script Hinglish ("mujhe kuch spicy chahiye") and Devanagari Hindi are supported.
 */
import type { AgentMessage } from './types.js';

export type ReplyLanguage = 'en' | 'hinglish';

const DEVANAGARI_RE = /[\u0900-\u097F]/;

// Words that are common in Hindi/Hinglish food messages and rare in English ones.
const HINGLISH_WORDS = [
  'mujhe', 'muje', 'mujhko', 'hume', 'humein', 'hamein', 'chahiye', 'chaiye', 'chaahiye',
  'karo', 'kardo', 'karna', 'karni', 'karwa', 'karwana', 'karwana',
  'dedo', 'dede', 'lao', 'laado', 'lado', 'bhejo', 'bhejdo', 'bhej', 'mangao', 'mangwao',
  'kuch', 'kuchh', 'koi', 'wala', 'wali', 'wale',
  'kam', 'jyada', 'zyada', 'jada', 'teekha', 'teekhi', 'tikha', 'tikhi', 'mirchi', 'masaledar',
  'haan', 'haa', 'haanji', 'nahi', 'nahin', 'nai', 'mat',
  'kitna', 'kitne', 'kitni', 'mein', 'bina', 'theek', 'thik', 'accha', 'acha', 'achha', 'chalega',
  'khana', 'khaana', 'meetha', 'mithai', 'jaldi', 'bhookh', 'bhook', 'yaar', 'bhai', 'bhaiya',
  'kaisa', 'kaisi', 'kaun', 'kya', 'kab', 'kahan', 'kidhar', 'lagao', 'laga', 'khila', 'pilao',
  'wahi', 'wohi', 'pichla', 'pichhla', 'purana', 'namaste', 'dhanyavaad', 'shukriya', 'swaad',
  'swad', 'hoon', 'hu', 'hun', 'hai', 'hain', 'ho',
];

const HINGLISH_RE = new RegExp(`\\b(?:${HINGLISH_WORDS.join('|')})\\b`, 'i');

export function isHinglish(text: string): boolean {
  if (DEVANAGARI_RE.test(text)) return true;
  return HINGLISH_RE.test(text);
}

export function detectReplyLanguage(text: string): ReplyLanguage {
  return isHinglish(text) ? 'hinglish' : 'en';
}

/** Reply language for a turn: Hinglish when the user writes Hinglish; short replies like "haan"/"yes" keep the previous user language. */
export function replyLanguageFor(messages: AgentMessage[], lastUserIdx: number): ReplyLanguage {
  const current = messages[lastUserIdx];
  if (current?.role !== 'user') return 'en';
  if (isHinglish(current.content)) return 'hinglish';
  if (current.content.trim().split(/\s+/).length <= 4) {
    for (let i = lastUserIdx - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return isHinglish(messages[i].content) ? 'hinglish' : 'en';
    }
  }
  return 'en';
}
