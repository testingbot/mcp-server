import { createRequire } from "module";

const require = createRequire(import.meta.url);
const TestingBot = require("testingbot-api");

const DEFAULT_API_BASE = "https://api.testingbot.com";
const PUBLIC_CATALOG_TTL_MS = 60_000;

interface CatalogEntry {
  value: unknown;
  until: number;
}

const catalogCache = new Map<string, CatalogEntry>();
const catalogInflight = new Map<string, Promise<unknown>>();

export function clearPublicCatalogCache(): void {
  catalogCache.clear();
  catalogInflight.clear();
}

export function cachedCatalogCall<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs = PUBLIC_CATALOG_TTL_MS,
  now: () => number = Date.now
): Promise<T> {
  if (ttlMs <= 0) return fetcher();
  const hit = catalogCache.get(key);
  if (hit && hit.until > now()) return Promise.resolve(hit.value as T);
  const running = catalogInflight.get(key);
  if (running) return running as Promise<T>;
  const p = Promise.resolve()
    .then(fetcher)
    .then((value) => {
      if (catalogCache.size >= 32) {
        const oldest = catalogCache.keys().next().value;
        if (oldest !== undefined) catalogCache.delete(oldest);
      }
      catalogCache.set(key, { value, until: now() + ttlMs });
      return value;
    })
    .finally(() => {
      catalogInflight.delete(key);
    });
  catalogInflight.set(key, p);
  return p;
}

// A `testingbot-api` client that authenticates with the caller's OAuth bearer
// instead of HTTP Basic. Every request in that package goes through `_send`
// (request, uploadFile, createSession), so that is the one place to swap the
// credentials: drop axios' `auth` (Basic) and set `Authorization: Bearer`.
//
// With no token (an anonymous call to a public tool such as getBrowsers) no
// Authorization header is sent at all.
//
// The package's constructor falls back to TESTINGBOT_KEY/SECRET env vars and
// ~/.testingbot when no key is passed. Dummy values stop that: a hosted process
// must never pick up an operator's own credentials.
export function createBearerApi(token: string | null, apiBase: string = DEFAULT_API_BASE): any {
  const api = new TestingBot({ api_key: "hosted", api_secret: "hosted" });
  const base = apiBase.replace(/\/+$/, "");
  const originalSend = api._send.bind(api);

  api._send = (requestOptions: any, callback?: any) => {
    const opts = { ...requestOptions, headers: { ...(requestOptions.headers || {}) } };
    delete opts.auth;
    delete opts.headers.Authorization;
    delete opts.headers.authorization;
    if (token) opts.headers.Authorization = `Bearer ${token}`;
    if (
      typeof opts.url === "string" &&
      opts.url.startsWith(`${DEFAULT_API_BASE}/`) &&
      base !== DEFAULT_API_BASE
    ) {
      opts.url = base + opts.url.slice(DEFAULT_API_BASE.length);
    }
    return originalSend(opts, callback);
  };

  // Cache public catalog endpoints briefly (60 s) with in-flight dedup.
  // getBrowsers is always public; getDevices is cached only when anonymous so
  // authenticated accounts with private devices always see their own list.
  const originalGetBrowsers = api.getBrowsers.bind(api);
  api.getBrowsers = (...args: any[]) =>
    args.length === 0
      ? cachedCatalogCall(`browsers:${base}`, () => originalGetBrowsers())
      : originalGetBrowsers(...args);

  if (!token) {
    const originalGetDevices = api.getDevices.bind(api);
    api.getDevices = (...args: any[]) =>
      args.length === 0
        ? cachedCatalogCall(`devices:${base}`, () => originalGetDevices())
        : originalGetDevices(...args);
  }

  // Share links are an md5 over key:secret; there is no key here. Refuse
  // rather than hand out a hash of the dummy values.
  api.getAuthenticationHashForSharing = () => {
    throw new Error("Share links are not available on the hosted MCP server.");
  };

  return api;
}
