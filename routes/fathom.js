const logger = require("../utils/logger").child({ module: "fathom" });
const express = require("express");

const Account = require("../models/Account");
const Booking = require("../models/Booking");
const { encrypt, decrypt } = require("../utils/crypto");
const fathomClient = require("../services/fathomClient");
const validate = require("../middleware/validate");
const { connectSchema, emptySchema } = require("../schemas/fathom");

const router = express.Router();

function webhookUrlFor(req, accountId) {
  // Fathom must reach this over TLS. Prefer the configured public URL; when
  // deriving from the request, force https rather than trusting req.protocol.
  const configured = process.env.PUBLIC_SERVER_URL || process.env.SERVER_URL;
  const base = configured || `https://${req.get("host")}`;
  return new URL(`/fathom-webhook/${accountId}`, base).toString();
}

function sendFathomError(res, err, fallback) {
  if (err instanceof fathomClient.FathomApiError) {
    const status = err.status === 401 ? 400 : err.status === 429 ? 429 : 502;
    return res.status(status).json({ error: err.message });
  }
  logger.error(`[fathom] ${fallback}:`, err);
  return res.status(500).json({ error: fallback });
}

// ─── GET /api/fathom/status ─────────────────────────────────────────────────
router.get("/status", async (req, res) => {
  try {
    const account = await Account.findById(req.account._id).select("fathom").lean();
    const f = account?.fathom;
    const recordings = f?.enabled
      ? await Booking.countDocuments({
          account_id: req.account._id,
          fathom_recording_url: { $ne: null },
        })
      : 0;

    res.json({
      connected: !!f?.enabled,
      // Never return the key itself — only whether one is stored.
      has_api_key: !!f?.api_key,
      webhook_registered: !!f?.webhook_id,
      webhook_url: webhookUrlFor(req, req.account._id),
      connected_at: f?.connected_at || null,
      recordings_attached: recordings,
    });
  } catch (err) {
    logger.error("[fathom] status error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── POST /api/fathom/connect ───────────────────────────────────────────────
router.post("/connect", validate(connectSchema), async (req, res) => {
  try {
    const apiKey = req.body.api_key;
    const existing = await Account.findById(req.account._id)
      .select("fathom.api_key fathom.webhook_id")
      .lean();

    // Registering the webhook doubles as the key check: a bad key fails here
    // and nothing is stored.
    const webhook = await fathomClient.createWebhook({
      apiKey,
      url: webhookUrlFor(req, req.account._id),
    });

    // Drop the previous webhook so a reconnect doesn't deliver every call twice.
    const oldKey = decrypt(existing?.fathom?.api_key);
    const oldWebhookId = existing?.fathom?.webhook_id;
    if (oldWebhookId && oldWebhookId !== webhook.id) {
      await fathomClient
        .deleteWebhook({ apiKey: oldKey || apiKey, webhookId: oldWebhookId })
        .catch((err) => logger.warn(`[fathom] Could not delete old webhook: ${err.message}`));
    }

    await Account.findByIdAndUpdate(req.account._id, {
      $set: {
        "fathom.api_key": encrypt(apiKey),
        "fathom.webhook_id": webhook.id,
        "fathom.webhook_secret": encrypt(webhook.secret),
        "fathom.enabled": true,
        "fathom.connected_at": new Date(),
      },
    });

    logger.info(`[fathom] Connected account ${req.account._id}`);
    res.json({ success: true, webhook_registered: true });
  } catch (err) {
    sendFathomError(res, err, "Could not connect Fathom");
  }
});

// ─── DELETE /api/fathom — disconnect ────────────────────────────────────────
router.delete("/", validate(emptySchema), async (req, res) => {
  try {
    const account = await Account.findById(req.account._id)
      .select("fathom.api_key fathom.webhook_id")
      .lean();
    const apiKey = decrypt(account?.fathom?.api_key);
    const webhookId = account?.fathom?.webhook_id;

    // The webhook is ours alone (created on connect), so remove it upstream.
    // A failure here must not block the disconnect: with the secret cleared,
    // the webhook route rejects any further delivery anyway.
    if (apiKey && webhookId) {
      await fathomClient
        .deleteWebhook({ apiKey, webhookId })
        .catch((err) => logger.warn(`[fathom] Could not delete webhook: ${err.message}`));
    }

    await Account.findByIdAndUpdate(req.account._id, {
      $set: {
        "fathom.api_key": null,
        "fathom.webhook_id": null,
        "fathom.webhook_secret": null,
        "fathom.enabled": false,
        "fathom.connected_at": null,
      },
    });

    logger.info(`[fathom] Disconnected account ${req.account._id}`);
    res.json({ success: true });
  } catch (err) {
    logger.error("[fathom] disconnect error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

module.exports = router;
