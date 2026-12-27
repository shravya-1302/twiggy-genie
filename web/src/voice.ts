// Suggest edits to a draft, never to an order or a confirmation.
export function menuSuggestion(text: string, recentMenu: boolean): string {
  const browsing = /\b(show|list|available|menu|dikhao|batao)\b/i.test(text);
  const food = /\b(starters?|snacks?|non[- ]?ve[gj]|kathi|chicken|paneer)\b/i.test(text);
  if (!browsing && !food) return '';
  let fixed = text.replace(/\bnon[- ]?(?:witch|which|whit|with|vej)\b(?=\s+(?:status|starters?|rolls?|roles?|rules?))/gi, 'non-veg');
  fixed = fixed.replace(/\b((?:non[- ]?)?veg\s+)status\b/gi, '$1starters');
  if (food || fixed !== text || (recentMenu && browsing)) {
    fixed = fixed.replace(/\b(roles?|rules?)\b(?=\s*(?:that are available|available|and starters?)?[.!?]*$)/i,
      word => word.toLowerCase().endsWith('s') ? 'rolls' : 'roll');
  }
  return fixed !== text ? fixed : '';
}
