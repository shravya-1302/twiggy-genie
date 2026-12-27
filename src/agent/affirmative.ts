// Accept only a complete confirmation. A matching word inside a refusal, question
// or edit request must never authorize checkout.
const APPROVALS = new Set([
  'हाँ', 'हां', 'हाँ जी', 'हां जी', 'ठीक है', 'ऑर्डर कर दो',
  'yes please', 'yes, please', 'yes confirm', 'yes, confirm', 'please confirm',
  'yes place it', 'yes, place it', 'yes go ahead', 'yes, go ahead', 'please place the order',
  'yes', 'yep', 'yeah', 'yup', 'ok', 'okay', 'sure', 'confirm', 'confirmed',
  'place it', 'place the order', 'place order', 'go ahead', 'do it', 'sounds good',
  'please do', 'order it', 'book it', 'haan', 'haan ji', 'ha', 'han', 'theek hai',
  'thik hai', 'chalega', 'kar do', 'order kar do', 'bhej do', 'haan kar do', 'haan, kar do',
]);

export function isAffirmative(text: string): boolean {
  const reply = text.trim().toLowerCase().replace(/[!.।]+$/, '').replace(/\s+/g, ' ').trim();
  return APPROVALS.has(reply);
}
