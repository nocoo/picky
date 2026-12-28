export interface Env {
  ENVIRONMENT: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
  LOCAL_USER_EMAIL: string;
  BRIDGE_KEY: string;
  MEMORY_API_KEY: string;
  BRIDGE_SECRET_ENC_KEY: string;
  DB: D1Database;
  MEDIA: R2Bucket;
  ASSETS: Fetcher;
}

export interface AccessUser {
  email: string;
  name: string;
}
