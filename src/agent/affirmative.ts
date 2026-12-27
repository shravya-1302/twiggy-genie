/**
 * Detects whether a user message clearly confirms a pending preview
 * (for example "yes", "confirm", "place the order", "haan").
 * The agent uses this in code so a place_order call cannot happen until the user says yes.
 */
const AFFIRM_RE =
  /^(?:yes|yep|yeah|yup|ok(?:ay)?|sure|confirm(?:ed)?|place it|place the order|go ahead|do it|sounds good|haan|ha|han|theek hai|thik hai|please do|order it|book it)\b/i;

const REJECT_RE = /^(?:no|nope|nahi|na|not now|cancel|wait|stop)\b/;
const SHORT_YES_RE = /\b(?:yes|confirm|place (?:the )?order|go ahead|do it)\b/i;
const SHORT_YES_MAX_LENGTH = 50;

export function isAffirmative(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[!.?]+$/g, '');
  if (!t) return false;
  if (REJECT_RE.test(t)) return false;
  return AFFIRM_RE.test(t) || (SHORT_YES_RE.test(t) && t.length < SHORT_YES_MAX_LENGTH);
}
