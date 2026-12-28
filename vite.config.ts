import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export interface ResolvedViteCloudflareOptions {
  readonly isTest: boolean;
  readonly remoteBindings: boolean;
  readonly persistPath: string;
  readonly port: number;
}

export function resolveViteCloudflareOptions(
  mode: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedViteCloudflareOptions {
  if (env.PICKY_MODE && env.PICKY_MODE !== mode) {
    throw new Error(
      `Conflicting modes: Vite mode="${mode}" does not match PICKY_MODE="${env.PICKY_MODE}"`,
    );
  }
  const isTest = mode === "test";
  const defaultPort = isTest ? "17072" : "7072";
  return {
    isTest,
    remoteBindings: !isTest,
    persistPath: isTest ? (env.PICKY_TEST_STATE ?? ".cloudflare/test-state") : ".cloudflare/state",
    port: Number(env.PICKY_PORT ?? defaultPort),
  };
}

export default defineConfig(({ mode }) => {
  const opts = resolveViteCloudflareOptions(mode);
  return {
    plugins: [
      react(),
      tailwindcss(),
      cloudflare({
        remoteBindings: opts.remoteBindings,
        inspectorPort: false,
        persistState: { path: opts.persistPath },
      }),
    ],
    resolve: {
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    },
    server: {
      host: "127.0.0.1",
      port: opts.port,
      strictPort: true,
      allowedHosts: ["picky.dev.hexly.ai"],
    },
  };
});
