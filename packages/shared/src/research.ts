import type { Product, SnapshotData } from './schemas.js';

/** Same UTC time next month, clamped to the last day of shorter months. */
export function shiftMonths(timestamp: number, months: number): number {
  const date = new Date(timestamp);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months, 1);
  const last = new Date(date);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, last.getUTCDate()));
  return date.getTime();
}

export function nextResearchAt(checkedAt: string): string {
  return new Date(shiftMonths(Date.parse(checkedAt), 1)).toISOString();
}

export type CatalogScope = 'dnb' | 'open_library' | 'facts' | 'icecat';

export function needsModel(product: Pick<Product, 'productType' | 'name' | 'gtin' | 'brandText'>) {
  return (
    product.productType === 'product' &&
    (product.name === `Produkt ${product.gtin}` ||
      product.name === `${product.brandText} (${product.gtin})`)
  );
}

export function catalogPlan(
  data: SnapshotData,
  gtin: string,
  product: Product | null,
  now: number,
  icecat?: boolean
): CatalogScope[] | 'hit' | 'miss' {
  if (
    product &&
    ![
      'open_food_facts',
      'open_beauty_facts',
      'open_pet_food_facts',
      'open_products_facts',
      'dnb',
      'open_library',
      'icecat',
    ].includes(product.source)
  )
    return 'hit';
  const checks = data.catalogChecks?.filter((c) => c.gtin === gtin) ?? [];
  const scopes: CatalogScope[] = /^(978|979)\d{10}$/.test(gtin)
    ? ['dnb', 'open_library', 'facts']
    : ['facts'];
  const useIcecat = icecat ?? data.icecatEnabled ?? checks.some((c) => c.scope === 'icecat');
  if (useIcecat) scopes.push('icecat');
  const due: CatalogScope[] = [];
  for (const scope of scopes) {
    const check = checks.find((c) => (c.scope ?? 'facts') === scope);
    if (!check || Date.parse(check.nextCheckAt) <= now) due.push(scope);
    else if (check.found && product && !(scope === 'facts' && useIcecat && needsModel(product)))
      return 'hit';
  }
  return due.length ? due : product && needsModel(product) ? 'hit' : 'miss';
}

export function catalogState(
  data: SnapshotData,
  gtin: string,
  product: Product | null,
  now: number
) {
  const plan = catalogPlan(data, gtin, product, now);
  return Array.isArray(plan) ? 'due' : plan;
}
