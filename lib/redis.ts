// Server-side only. Initialization is explicit so an unconfigured Redis service
// cannot break unrelated GLORIFIER startup or silently select another database.
import { Redis } from "@upstash/redis";

let client: Redis | undefined;
let configuredUrl: string | undefined;
let configuredToken: string | undefined;

export function getRedis(): Redis {
  if (typeof window !== "undefined") {
    throw new Error("Upstash Redis is server-side only.");
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || /\s/.test(url) || /\s/.test(token)) {
    throw new Error("Configure UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN on the server.");
  }

  let endpoint: URL;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error("Invalid Upstash Redis HTTPS endpoint.");
  }
  if (endpoint.protocol !== "https:" || !endpoint.hostname.endsWith(".upstash.io") ||
      endpoint.username || endpoint.password || endpoint.port ||
      endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
    throw new Error("Invalid Upstash Redis HTTPS endpoint.");
  }

  if (!client || configuredUrl !== endpoint.origin || configuredToken !== token) {
    client = new Redis({
      url: endpoint.origin,
      token,
      enableTelemetry: false,
      retry: false,
    });
    configuredUrl = endpoint.origin;
    configuredToken = token;
  }

  return client;
}
