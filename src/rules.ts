import type { Diet, Dish, User } from './types.js';
import { ApiError } from './errors.js';

/** Diets accepted by the API, profile and signup form. */
export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

const DIET_ALIASES: Record<string, Diet> = {
  veg: 'veg',
  vegetarian: 'veg',
  jain: 'jain',
  eggetarian: 'eggetarian',
  eggitarian: 'eggetarian',
  'egg-etarian': 'eggetarian',
  nonveg: 'nonveg',
  'non-veg': 'nonveg',
  'non_veg': 'nonveg',
  'non vegetarian': 'nonveg',
  'non-vegetarian': 'nonveg',
  omnivore: 'nonveg',
  any: 'nonveg',
};

export function normalizeDiet(value: unknown): Diet | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return DIET_ALIASES[key] ?? null;
}


const ALLERGEN_ALIASES: Record<string, string[]> = {
  peanut: ['peanut'],
  peanuts: ['peanut'],
  tree_nut: ['tree_nut'],
  'tree nut': ['tree_nut'],
  'tree nuts': ['tree_nut'],
  treenut: ['tree_nut'],
  nuts: ['peanut', 'tree_nut'],
  nut: ['peanut', 'tree_nut'],
  dairy: ['dairy'],
  milk: ['dairy'],
  lactose: ['dairy'],
  gluten: ['gluten'],
  wheat: ['gluten'],
  soy: ['soy'],
  soya: ['soy'],
  egg: ['egg'],
  eggs: ['egg'],
  shellfish: ['shellfish'],
  'shell fish': ['shellfish'],
  prawn: ['shellfish'],
  shrimp: ['shellfish'],
};

/** Turn user-supplied allergen labels into canonical dataset allergen names. */
export function normalizeAllergens(list: unknown): string[] {
  const input = Array.isArray(list) ? list : typeof list === 'string' ? list.split(',') : [];
  const out = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const key = raw.trim().toLowerCase().replace(/-/g, '_');
    if (!key) continue;
    const mapped = ALLERGEN_ALIASES[key] ?? ALLERGEN_ALIASES[key.replace(/_/g, ' ')];
    if (mapped) mapped.forEach((a) => out.add(a));
    else out.add(key);
  }
  return [...out].sort();
}

export function dietAllowsDish(diet: Diet, dish: Pick<Dish, 'veg_type' | 'jain_friendly'>): boolean {
  switch (diet) {
    case 'veg':
      return dish.veg_type === 'veg';
    case 'jain':
      return dish.veg_type === 'veg' && dish.jain_friendly === true;
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'nonveg':
      return true;
  }
}

export function dishHasAllergen(dish: Pick<Dish, 'allergens'>, allergens: string[]): string[] {
  if (!allergens.length || !dish.allergens?.length) return [];
  const set = new Set(dish.allergens.map((a) => a.toLowerCase()));
  return allergens.filter((a) => set.has(a.toLowerCase()));
}

export function dishViolationReason(
  profile: { diet: Diet; allergens: string[] },
  dish: Pick<Dish, 'name' | 'veg_type' | 'jain_friendly' | 'allergens'>,
): string | null {
  const hits = dishHasAllergen(dish, profile.allergens);
  if (hits.length) return `contains ${hits.join(', ')} (allergen on your profile)`;
  if (!dietAllowsDish(profile.diet, dish)) {
    if (profile.diet === 'jain') return 'not Jain-friendly (must be vegetarian and Jain-friendly)';
    if (profile.diet === 'veg') return 'not vegetarian';
    if (profile.diet === 'eggetarian') return 'not vegetarian or egg';
  }
  return null;
}

/** Code-level guardrail. Throws when a dish breaks the user's diet or allergen profile. */
export function assertDishAllowed(user: Pick<User, 'diet' | 'allergens'>, dish: Pick<Dish, 'id' | 'name' | 'veg_type' | 'jain_friendly' | 'allergens'>): void {
  const hits = dishHasAllergen(dish, user.allergens);
  if (hits.length) {
    throw new ApiError(
      422,
      'ALLERGEN_CONFLICT',
      `Cannot add ${dish.name} (${dish.id}): it contains ${hits.join(', ')}, which is on your allergen profile.`,
      { dish_id: dish.id, allergens: hits },
    );
  }
  if (!dietAllowsDish(user.diet, dish)) {
    throw new ApiError(
      422,
      'DIET_CONFLICT',
      `Cannot add ${dish.name} (${dish.id}): it does not match your ${user.diet} diet.`,
      { dish_id: dish.id, diet: user.diet, veg_type: dish.veg_type, jain_friendly: dish.jain_friendly },
    );
  }
}
