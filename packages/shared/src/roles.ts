import type { RelationshipRole } from './schemas.js';

const ROLE_LABELS_DE: Record<RelationshipRole, string> = {
  published_by: 'Verlag',
  brand_owned_by: 'Markeninhaber',
  manufactured_by: 'Hersteller',
  packaged_by: 'Abfüller/Verpacker',
  last_handled_by: 'letzter Bearbeitungsbetrieb',
  distributed_by: 'Vertrieb',
  operated_by: 'Betreiber',
  owned_by: 'Eigentümer',
  controlled_by: 'Kontrolle',
  consolidated_by: 'konsolidierende Gesellschaft',
};

export const ROLE_PRIORITY: Record<RelationshipRole, number> = {
  published_by: 1,
  brand_owned_by: 1,
  manufactured_by: 2,
  packaged_by: 3,
  last_handled_by: 4,
  operated_by: 5,
  distributed_by: 6,
  owned_by: 7,
  controlled_by: 8,
  consolidated_by: 9,
};

export function formatRoleDe(role: RelationshipRole): string {
  return ROLE_LABELS_DE[role];
}
