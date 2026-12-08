const logger = require("../utils/logger").child({ module: "fathomClient" });

const BASE_URL = "https://api.fathom.ai/external/v1";
const TIMEOUT_MS = 30_000;

class FathomApiError extends Error {
  constructor(status, message) {
    super(message || `Fathom request failed (HTTP ${status})`);
    this.name = "FathomApiError";
    this.status = status;
  }
}

/**
 * Only the HTTP status is ever surfaced — Fathom bodies can carry meeting
 * content, which must not end up in logs or in a client-facing error.
 */
function classify(status) {
  if (status === 401) return new FathomApiError(401, "The Fathom API key is invalid or expired.");
  if (status === 429) return new FathomApiError(429, "Fathom rate limit reached. Retry shortly.");
  if (status === 404) return new FathomApiError(404, "Not found on Fathom.");
  return new FathomApiError(status);
}

async function fathomRequest({ apiKey, path, method = "GET", body }) {
  if (!apiKey) throw new FathomApiError(401, "No Fathom API key configured.");
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Invalid Fathom API path");

  let response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        "X-Api-Key": apiKey,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new FathomApiError(502, "Could not reach Fathom.");
  }

  if (!response.ok) {
    logger.warn(`[fathom] ${method} ${path} -> HTTP ${response.status}`);
    throw classify(response.status);
  }

  if (response.status === 204) return undefined;
  return response.json();
}

/**
 * Registers a webhook that fires when a recording's content is ready. Returns
 * `{ id, secret }` — the secret is Fathom-minted (`whsec_…`) and is what the
 * delivery signatures are computed with.
 */
async function createWebhook({ apiKey, url }) {
  const webhook = await fathomRequest({
    apiKey,
    path: "/webhooks",
    method: "POST",
    body: {
      destination_url: url,
      triggered_for: ["my_recordings", "shared_external_recordings"],
      include_summary: true,
      include_transcript: false,
      include_action_items: false,
      include_crm_matches: false,
    },
  });
  if (!webhook?.id || !webhook?.secret) {
    throw new FathomApiError(502, "Fathom did not return a webhook id and secret.");
  }
  return { id: String(webhook.id), secret: webhook.secret };
}

/** Deletes a webhook. A webhook that is already gone counts as deleted. */
async function deleteWebhook({ apiKey, webhookId }) {
  try {
    await fathomRequest({
      apiKey,
      path: `/webhooks/${encodeURIComponent(webhookId)}`,
      method: "DELETE",
    });
  } catch (err) {
    if (err instanceof FathomApiError && err.status === 404) return;
    throw err;
  }
}

/** Returns the recording's summary markdown, or null when Fathom has none. */
async function getSummary({ apiKey, recordingId }) {
  const data = await fathomRequest({
    apiKey,
    path: `/recordings/${encodeURIComponent(recordingId)}/summary`,
  });
  return data?.summary?.markdown_formatted || null;
}

module.exports = {
  BASE_URL,
  FathomApiError,
  fathomRequest,
  createWebhook,
  deleteWebhook,
  getSummary,
};
