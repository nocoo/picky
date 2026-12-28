import { bindings, defineConfig } from "cf/config";

export const PROD_D1_ID = "c2d4d492-855a-465d-af65-d6b7f697b0fa";
export const PROD_R2_BUCKET = "picky-media";
export const TEST_D1_ID = "00000000-0000-4000-8000-000000000002";
export const TEST_R2_BUCKET = "picky-test-media";

const ACCOUNT_ID = "d51a8fde361e4be31db17d8c56737c1f";
const ACCESS_TEAM_DOMAIN = "nocoo";

export function buildWorkerConfig(mode: string | undefined) {
  if (mode === "test") {
    return {
      accountId: ACCOUNT_ID,
      worker: {
        name: "picky-test",
        compatibilityDate: "2026-09-18",
        compatibilityFlags: ["nodejs_compat"],
        entrypoint: "worker/src/index.ts",
        workersDev: false,
        previewUrls: false,
        assets: {
          notFoundHandling: "single-page-application" as const,
          runWorkerFirst: true,
        },
        env: {
          ENVIRONMENT: bindings.text("test"),
          CF_ACCESS_TEAM_DOMAIN: bindings.text(ACCESS_TEAM_DOMAIN),
          CF_ACCESS_AUD: bindings.text("test-aud"),
          LOCAL_USER_EMAIL: bindings.text("test@example.test"),
          BRIDGE_KEY: bindings.text("test-bridge-key"),
          MEMORY_API_KEY: bindings.text("test-memory-api-key"),
          BRIDGE_SECRET_ENC_KEY: bindings.text("0123456789abcdef0123456789abcdef"),
          DB: bindings.d1({
            name: "picky-test",
            id: TEST_D1_ID,
            dev: { remote: false },
          }),
          MEDIA: bindings.r2({
            name: TEST_R2_BUCKET,
            dev: { remote: false },
          }),
          ASSETS: bindings.assets(),
        },
      },
    };
  }

  const isLocal = mode === "development";
  return {
    accountId: ACCOUNT_ID,
    worker: {
      name: isLocal ? "picky-local" : "picky-web",
      compatibilityDate: "2026-09-18",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "worker/src/index.ts",
      workersDev: false,
      previewUrls: false,
      observability: {
        enabled: true,
        headSamplingRate: 1,
      },
      assets: {
        notFoundHandling: "single-page-application" as const,
        runWorkerFirst: true,
      },
      ...(isLocal ? {} : { domains: ["picky.hexly.ai"] }),
      env: {
        ENVIRONMENT: bindings.text(isLocal ? "local" : "production"),
        CF_ACCESS_TEAM_DOMAIN: bindings.text(ACCESS_TEAM_DOMAIN),
        CF_ACCESS_AUD: bindings.text(process.env.PICKY_CF_ACCESS_AUD ?? ""),
        LOCAL_USER_EMAIL: bindings.text(isLocal ? "nocoo@gmail.com" : ""),
        BRIDGE_KEY: isLocal ? bindings.text(process.env.PICKY_BRIDGE_KEY ?? "") : bindings.secret(),
        MEMORY_API_KEY: isLocal
          ? bindings.text(process.env.PICKY_MEMORY_API_KEY ?? "")
          : bindings.secret(),
        BRIDGE_SECRET_ENC_KEY: isLocal
          ? bindings.text(process.env.PICKY_BRIDGE_SECRET_ENC_KEY ?? "")
          : bindings.secret(),
        DB: bindings.d1({
          name: "picky-db",
          id: PROD_D1_ID,
          dev: { remote: isLocal },
        }),
        MEDIA: bindings.r2({
          name: PROD_R2_BUCKET,
          dev: { remote: isLocal },
        }),
        ASSETS: bindings.assets(),
      },
    },
  };
}

export default defineConfig((ctx) => buildWorkerConfig(ctx.mode));
