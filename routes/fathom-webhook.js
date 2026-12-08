const logger = require("../utils/logger").child({ module: "fathom-webhook" });
const express = require("express");
const mongoose = require("mongoose");

const Account = require("../models/Account");
const { decrypt } = require("../utils/crypto");
const fathomClient = require("../services/fathomClient");
const { verifyFathomSignature, attachFathomMeeting } = require("../services/fathomMeeting");

const router = express.Router();

// ─── POST /fathom-webhook/:accountId — a recording's content is ready ───────
//
// Mounted before express.json() with a rawBody verify hook: the signature
// covers the exact bytes Fathom sent.
router.post("/:accountId", async (req, res) => {
  const { accountId } = req.params;

  if (!mongoose.Types.ObjectId.isValid(accountId)) {
    return res.status(404).json({ error: "Unknown account" });
  }

  const account = await Account.findById(accountId).select("fathom").lean();
  const connection = account?.fathom;

  if (!connection?.enabled || !connection.webhook_secret) {
    logger.warn(`[fathom-webhook] No active Fathom connection for account ${accountId}`);
    return res.status(404).json({ error: "Unknown account" });
  }

  const valid = verifyFathomSignature({
    headers: req.headers,
    rawBody: req.rawBody,
    secret: decrypt(connection.webhook_secret),
  });

  if (!valid) {
    logger.warn(`[fathom-webhook] Invalid signature for account ${accountId}`);
    return res.status(401).json({ error: "Invalid signature" });
  }

  // Acknowledge first — Fathom retries on non-2xx, and the summary fetch below
  // can be slow.
  res.status(200).json({ status: "ok" });

  const apiKey = decrypt(connection.api_key);
  attachFathomMeeting({
    accountId: account._id,
    payload: req.body,
    fetchSummary: apiKey
      ? (recordingId) => fathomClient.getSummary({ apiKey, recordingId })
      : null,
  }).catch((err) => {
    logger.error("[fathom-webhook] Processing error:", err);
  });
});

module.exports = router;
