/** Shared UI options used by the auth screen and the chat screen. */

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';

export const DIETS: { id: Diet; label: string; hint: string }[] = [
  { id: 'veg', label: 'Vegetarian', hint: 'Veg dishes only' },
  { id: 'jain', label: 'Jain', hint: 'Veg + Jain-friendly' },
  { id: 'eggetarian', label: 'Eggetarian', hint: 'Veg + egg' },
  { id: 'nonveg', label: 'Non-veg', hint: 'Anything' },
];

/** Display names for the dataset allergen ids. Unknown ids fall back to plain text. */
const ALLERGEN_LABELS: Record<string, string> = {
  peanut: 'Peanut',
  tree_nut: 'Tree nuts',
  dairy: 'Dairy',
  gluten: 'Gluten',
  soy: 'Soy',
  egg: 'Egg',
  shellfish: 'Shellfish',
};

export function allergenLabel(id: string): string {
  return ALLERGEN_LABELS[id] ?? id.replace(/_/g, ' ');
}
