export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  ALLOW_DEV_AUTH?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  OFF_USER_AGENT?: string;
  OFF_API_BASE_URL?: string;
}

export interface WorkerDeps {
  fetchFn?: typeof fetch;
  now?: () => Date;
}
