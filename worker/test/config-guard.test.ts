import { describe, expect, test } from "bun:test";
import {
  PROD_D1_ID,
  PROD_R2_BUCKET,
  TEST_D1_ID,
  TEST_R2_BUCKET,
  buildWorkerConfig,
} from "../../cloudflare.config.ts";
import { resolveViteCloudflareOptions } from "../../vite.config.ts";

describe("cloudflare.config.ts and vite.config.ts isolation guard", () => {
  test("test mode strictly uses local mock D1 and R2 and never touches prod IDs", () => {
    const cfg = buildWorkerConfig("test");
    const env = cfg.worker.env;
    expect(env.ENVIRONMENT.value).toBe("test");
    expect(env.DB.id).toBe(TEST_D1_ID);
    expect(env.DB.id).not.toBe(PROD_D1_ID);
    expect(env.DB.dev?.remote).toBe(false);
    expect(env.MEDIA.name).toBe(TEST_R2_BUCKET);
    expect(env.MEDIA.name).not.toBe(PROD_R2_BUCKET);
    expect(env.MEDIA.dev?.remote).toBe(false);
  });

  test("development mode connects directly to prod D1/R2 with no hardcoded secret fallbacks", () => {
    const prevBridge = process.env.PICKY_BRIDGE_KEY;
    const prevMem = process.env.PICKY_MEMORY_API_KEY;
    const prevEnc = process.env.PICKY_BRIDGE_SECRET_ENC_KEY;
    Reflect.deleteProperty(process.env, "PICKY_BRIDGE_KEY");
    Reflect.deleteProperty(process.env, "PICKY_MEMORY_API_KEY");
    Reflect.deleteProperty(process.env, "PICKY_BRIDGE_SECRET_ENC_KEY");
    try {
      const cfg = buildWorkerConfig("development");
      const env = cfg.worker.env;
      expect(env.ENVIRONMENT.value).toBe("local");
      expect(env.DB.id).toBe(PROD_D1_ID);
      expect(env.DB.dev?.remote).toBe(true);
      expect(env.MEDIA.name).toBe(PROD_R2_BUCKET);
      expect(env.MEDIA.dev?.remote).toBe(true);
      expect(env.BRIDGE_KEY).toEqual({ type: "text", value: "" });
      expect(env.MEMORY_API_KEY).toEqual({ type: "text", value: "" });
      expect(env.BRIDGE_SECRET_ENC_KEY).toEqual({ type: "text", value: "" });
    } finally {
      if (prevBridge !== undefined) process.env.PICKY_BRIDGE_KEY = prevBridge;
      if (prevMem !== undefined) process.env.PICKY_MEMORY_API_KEY = prevMem;
      if (prevEnc !== undefined) process.env.PICKY_BRIDGE_SECRET_ENC_KEY = prevEnc;
    }
  });

  test("production mode binds picky.hexly.ai and clears LOCAL_USER_EMAIL", () => {
    const cfg = buildWorkerConfig(undefined);
    const env = cfg.worker.env;
    expect(env.ENVIRONMENT.value).toBe("production");
    expect(env.LOCAL_USER_EMAIL.value).toBe("");
    expect(env.DB.id).toBe(PROD_D1_ID);
    expect(env.MEDIA.name).toBe(PROD_R2_BUCKET);
    expect("domains" in cfg.worker ? cfg.worker.domains : undefined).toEqual(["picky.hexly.ai"]);
  });

  test("vite resolves test isolation solely from Vite mode and rejects PICKY_MODE mismatch", () => {
    const testOpts = resolveViteCloudflareOptions("test", {});
    expect(testOpts.isTest).toBe(true);
    expect(testOpts.remoteBindings).toBe(false);
    expect(testOpts.persistPath).toBe(".cloudflare/test-state");
    expect(testOpts.port).toBe(17072);

    const devOpts = resolveViteCloudflareOptions("development", {});
    expect(devOpts.isTest).toBe(false);
    expect(devOpts.remoteBindings).toBe(true);
    expect(devOpts.persistPath).toBe(".cloudflare/state");
    expect(devOpts.port).toBe(7072);

    expect(() => resolveViteCloudflareOptions("test", { PICKY_MODE: "development" })).toThrow(
      /Conflicting modes/,
    );
  });
});
