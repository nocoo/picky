import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export function createTestMiniflare(): Miniflare {
  return new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response("ok") } }',
      d1Databases: ["DB"],
      r2Buckets: ["MEDIA"],
    }),
  );
}
