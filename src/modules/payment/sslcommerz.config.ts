import { HttpError } from "../../errors.js";

/**
 * SSLCommerz configuration (Task 14, Step 3).
 *
 * Reads only from backend environment variables. Values are never
 * logged, returned to clients, or exposed to the frontend.
 */

export type SslCommerzConfig = {
  storeId: string;
  storePassword: string;
  isLive: boolean;
  callbackBaseUrl: string;
};

function requireEnvValue(name: string): string {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(
      500,
      "SSL_COMMERZ_CONFIG_INCOMPLETE",
      `${name} is not configured. Set SSL_COMMERZ_STORE_ID, SSL_COMMERZ_STORE_PASSWORD, SSL_COMMERZ_STORE_IS_LIVE and SSL_COMMERZ_CALLBACK_BASE_URL in the backend environment.`,
    );
  }
  return value;
}

function parseBooleanFlag(raw: string, name: string): boolean {
  const value = raw.trim().toLowerCase();
  if (value === "true" || value === "1" || value === "yes") return true;
  if (value === "false" || value === "0" || value === "no") return false;
  throw new HttpError(
    500,
    "SSL_COMMERZ_CONFIG_INVALID",
    `${name} must be true or false.`,
  );
}

/**
 * Public frontend origin for post-callback browser redirects
 * (Task 14, Step 6).
 *
 * Resolution order (approved plan): `FRONTEND_BASE_URL` →
 * `CORS_ORIGIN` → `BETTER_AUTH_URL`. Returns `null` when none of them
 * is a valid absolute http(s) URL — callers then fall back to their
 * JSON response instead of redirecting (never crashes processing).
 * Values are never logged or returned to clients.
 */
export function loadFrontendBaseUrl(): string | null {
  const candidates = [
    process.env.FRONTEND_BASE_URL,
    process.env.CORS_ORIGIN,
    process.env.BETTER_AUTH_URL,
  ];
  for (const raw of candidates) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (value === "") continue;
    try {
      const url = new URL(value);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return value.replace(/\/+$/, "");
      }
    } catch {
      // Not an absolute URL — try the next fallback.
    }
  }
  return null;
}

/** Load and validate the SSLCommerz configuration. Throws HttpError on any problem. */
export function loadSslCommerzConfig(): SslCommerzConfig {
  const storeId = requireEnvValue("SSL_COMMERZ_STORE_ID");
  const storePassword = requireEnvValue("SSL_COMMERZ_STORE_PASSWORD");
  const isLive = parseBooleanFlag(
    requireEnvValue("SSL_COMMERZ_STORE_IS_LIVE"),
    "SSL_COMMERZ_STORE_IS_LIVE",
  );
  const callbackBaseUrl = requireEnvValue(
    "SSL_COMMERZ_CALLBACK_BASE_URL",
  ).replace(/\/+$/, "");
  return { storeId, storePassword, isLive, callbackBaseUrl };
}
