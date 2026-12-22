import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS = [
  path.resolve(__dirname, '../../migrations/0001_init.sql'),
  path.resolve(__dirname, '../../migrations/0002_catalog.sql'),
  path.resolve(__dirname, '../../migrations/0003_phase2_ocr.sql'),
  path.resolve(__dirname, '../../migrations/0004_phase3_research.sql'),
  path.resolve(__dirname, '../../migrations/0005_dip_identity.sql'),
  path.resolve(__dirname, '../../migrations/0006_catalog.sql'),
  path.resolve(__dirname, '../../migrations/0007_ownership.sql'),
  path.resolve(__dirname, '../../migrations/0008_users.sql'),
];
export const LOCAL_SEEDS = [
  path.resolve(__dirname, '../../seeds/0001_products.sql'),
  path.resolve(__dirname, '../../seeds/0002_local_fixtures.sql'),
];
export const FIXED_NOW = new Date('2026-12-20T12:00:00Z');

export function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    ALLOW_DEV_AUTH: 'true',
    OFF_USER_AGENT: 'impact-scan-test/0.3',
    OFF_API_BASE_URL: 'https://off.example.test',
    WIKIDATA_API_BASE_URL: 'https://wikidata.example.test/w/api.php',
    DEWIKI_API_BASE_URL: 'https://dewiki.example.test/w/api.php',
    GLEIF_API_BASE_URL: 'https://gleif.example.test/api/v1',
    LOBBYREGISTER_BASE_URL: 'https://lobby.example.test',
    DIP_API_BASE_URL: 'https://dip.example.test/api/v1',
    AI_OCR_DAILY_LIMIT: '5',
    AI_DOC_DAILY_LIMIT: '1',
    ...overrides,
  };
}
