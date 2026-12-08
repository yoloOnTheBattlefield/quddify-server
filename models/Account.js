const mongoose = require("mongoose");
const { encrypt, decrypt } = require("../utils/crypto");

const AccountSchema = new mongoose.Schema(
  {
    name: { type: String, default: null },
    // Legacy Go High Level location id. GHL is gone; this stays only so webhook
    // URLs registered with ?account=<ghl id> still resolve (utils/findAccountByRef).
    ghl: { type: String, default: null },
    calendly: { type: String, default: null },
    calendly_token: { type: String, default: null },
    calendly_user_uri: { type: String, default: null },
    stripe_webhook_secret: { type: String, default: null },
    openai_token: { type: String, default: null },
    claude_token: { type: String, default: null },
    gemini_token: { type: String, default: null },
    default_platform: { type: String, enum: ["instagram", "linkedin"], default: "instagram" },
    has_outbound: { type: Boolean, default: false },
    has_research: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    api_key: { type: String, unique: true, sparse: true },
    tracking_enabled: { type: Boolean, default: false },
    tracking_conversion_rules: [{ type: String }],
    ig_session: {
      ig_username: { type: String, default: null },
      session_id: { type: String, default: null },
      csrf_token: { type: String, default: null },
      ds_user_id: { type: String, default: null },
    },
    ig_sessions: [
      {
        ig_username: { type: String, required: true },
        session_id: { type: String },
        csrf_token: { type: String },
        ds_user_id: { type: String },
        added_at: { type: Date, default: Date.now },
      },
    ],
    ig_oauth: {
      access_token: { type: String, default: null },
      page_access_token: { type: String, default: null },
      page_id: { type: String, default: null },
      ig_user_id: { type: String, default: null },
      ig_username: { type: String, default: null },
      connected_at: { type: Date, default: null },
    },
    // Zernio — optional paid connection provider, an alternative to reaching
    // Instagram through our own Meta app. Opt-in per account; Meta is default.
    zernio: {
      api_key: { type: String, default: null },
      profile_id: { type: String, default: null },
      zernio_account_id: { type: String, default: null },
      ig_user_id: { type: String, default: null },
      ig_username: { type: String, default: null },
      webhook_id: { type: String, default: null },
      webhook_secret: { type: String, default: null },
      enabled: { type: Boolean, default: false },
      connected_at: { type: Date, default: null },
    },
    // Cal.com — event-type webhook for the Instagram call booking page
    calcom: {
      webhook_id: { type: String, default: null },
      webhook_secret: { type: String, default: null },
      event_type_ids: { type: [Number], default: [] },
      booking_url: { type: String, default: null },
      enabled: { type: Boolean, default: false },
      connected_at: { type: Date, default: null },
    },
    // Fathom — call recorder. A webhook attaches each recording and its summary
    // to the matching booking.
    fathom: {
      api_key: { type: String, default: null },
      webhook_id: { type: String, default: null },
      webhook_secret: { type: String, default: null },
      enabled: { type: Boolean, default: false },
      connected_at: { type: Date, default: null },
    },
    ig_proxy: { type: String, default: null },
    apify_token: { type: String, default: null },
    replicate_token: { type: String, default: null },
    deleted: { type: Boolean, default: false },
    deleted_at: { type: Date, default: null },
    push_notifications_enabled: { type: Boolean, default: true },
    telegram_bot_token: { type: String, default: null },
    telegram_chat_id: { type: String, default: null },
    lead_visibility: {
      dms: { type: Boolean, default: true },
      outbound: { type: Boolean, default: true },
    },
  },
  { collection: "accounts", versionKey: false },
);

// ---------- Encryption helpers for sensitive tokens ----------

const ENCRYPTED_FIELDS = [
  "openai_token",
  "claude_token",
  "gemini_token",
  "apify_token",
  "replicate_token",
  "calendly_token",
  "ig_oauth.access_token",
  "ig_oauth.page_access_token",
  "zernio.api_key",
  "zernio.webhook_secret",
  "calcom.webhook_secret",
  "fathom.api_key",
  "fathom.webhook_secret",
  "stripe_webhook_secret",
  "telegram_bot_token",
];

/**
 * Encrypts a plaintext value for storage.
 */
AccountSchema.statics.encryptField = function (value) {
  return encrypt(value);
};

/**
 * Decrypts an encrypted value (returns plaintext if not encrypted).
 */
AccountSchema.statics.decryptField = function (value) {
  return decrypt(value);
};

/**
 * Returns the list of field paths that should be encrypted.
 */
AccountSchema.statics.ENCRYPTED_FIELDS = ENCRYPTED_FIELDS;

AccountSchema.index({ ghl: 1 }, { partialFilterExpression: { ghl: { $type: "string" } } });
AccountSchema.index({ "ig_oauth.ig_user_id": 1 }, { sparse: true });
AccountSchema.index({ "zernio.ig_user_id": 1 }, { sparse: true });

module.exports = mongoose.model("Account", AccountSchema);
