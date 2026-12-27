import type { ReplyLanguage } from './language.js';
import type { presentDish } from '../catalog.js';

type Dish = ReturnType<typeof presentDish>;
type SearchResult = { dishes: Dish[]; applied: { match: string } };

// Only handle simple list requests here. Leave named dishes, orders and extra constraints to the agent.
export function browseQueries(text: string): string[] {
  const normalized = text.toLowerCase()
    .replace(/नॉन[ -]?वेज(?:िटेरियन)?|non[ -]?veg(?:etarian)?/g, 'nonveg')
    .replace(/वेज|शाकाहारी/g, 'veg')
    .replace(/स्टार्टर(?:्स)?|starters?/g, 'starter')
    .replace(/रोल(?:्स)?|rolls?/g, 'roll')
    .replace(/दिखा(?:ओ|इए|एं)|बताओ|लिस्ट|सूची/g, 'show')
    .replace(/मुझे|कुछ|और|की|का|के|हैं|उपलब्ध|[,.?!।&]/g, ' ')
    .replace(/\b(?:me|the|that|are|available|of|a|some|and|please|mujhe|aur|ki|ke|ka|kuch|bhi|hai|hain)\b/g, ' ')
    .trim().replace(/\s+/g, ' ');
  if (!/\b(show|list|dikhao|batao)\b/.test(normalized)) return [];
  const request = normalized.replace(/\b(show|list|dikhao|batao)\b/g, ' ').trim().replace(/\s+/g, ' ');
  const match = /^(?:(veg|nonveg) )?(starter|roll)(?: (starter|roll))?$/.exec(request);
  if (!match) return [];
  const prefix = match[1] ? match[1] + ' ' : '';
  return [...new Set(match.slice(2).filter(Boolean))].map(category => prefix + category);
}

export function menuSection(query: string, data: unknown, lang: ReplyLanguage, separateRolls: boolean) {
  const result = data as SearchResult | undefined;
  const rolls = query.endsWith('roll');
  const title = query.replace('nonveg', 'non-veg') + 's';
  const heading = '**' + title[0].toUpperCase() + title.slice(1) + '**';
  if (!result?.dishes) return heading + '\n' + (lang === 'en' ? 'Search unavailable. Please retry.' : 'Search nahi hua. Phir try karein.');
  // Similar dishes are suggestions, never a match for a strict category or diet.
  const dishes = result.applied.match === 'similar' ? [] : result.dishes.filter(d => {
    const isRoll = /\brolls?\b/i.test(d.name);
    if (rolls) return isRoll;
    return (!separateRolls || !isRoll) && !/\b(biryani|thali|curry|rice|bowl)\b/i.test(d.name);
  });
  const lines = dishes.slice(0, separateRolls ? 5 : 10).map(d => `- ${d.name} · ${d.restaurant_name} · ₹${d.price} · ★ ${d.rating}`);
  return heading + '\n' + (lines.join('\n') || (lang === 'en' ? 'No matching items available.' : 'Koi matching item nahi mila.'));
}
