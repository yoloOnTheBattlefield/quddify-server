const crypto = require("crypto");
const logger = require("../utils/logger").child({ module: "fathomMeeting" });

const Booking = require("../models/Booking");
const Lead = require("../models/Lead");

const SIGNATURE_TOLERANCE_SECONDS = 300;
// A recording is attached to the booking nearest in time, within this window.
const MATCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function header(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Verifies a Fathom delivery. Fathom signs Svix-style: HMAC-SHA256 over
 * `${webhook-id}.${webhook-timestamp}.${rawBody}`, keyed with the base64
 * decoded part of the `whsec_…` secret, base64 encoded. `webhook-signature`
 * holds one or more space-separated `v1,<sig>` entries.
 */
function verifyFathomSignature({ headers, rawBody, secret, now = Date.now() }) {
  if (!secret || !rawBody) return false;

  const id = header(headers, "webhook-id");
  const timestamp = header(headers, "webhook-timestamp");
  const signatureHeader = header(headers, "webhook-signature");
  if (!id || !timestamp || !signatureHeader) return false;

  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(now / 1000) - ts) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const keyPart = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const key = Buffer.from(keyPart, "base64");
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody);
  const expected = Buffer.from(
    crypto.createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64"),
  );

  return signatureHeader.split(" ").some((entry) => {
    const parts = entry.split(",");
    const candidate = Buffer.from(parts.length > 1 ? parts[1] : parts[0]);
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  });
}

function toDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Pulls the fields we use out of a Fathom meeting payload. Fathom does not
 * document the webhook body separately; it follows the Meeting schema of the
 * list-meetings endpoint, so this reads that shape and tolerates missing parts.
 * Returns null when there is nothing to attach.
 */
function normalizeFathomMeeting(payload) {
  const meeting = payload?.meeting || payload;
  if (!meeting || typeof meeting !== "object") return null;

  const recordingId = meeting.recording_id != null ? String(meeting.recording_id) : null;
  const url = meeting.url || null;
  if (!recordingId && !url) return null;

  const recorderEmail = (meeting.recorded_by?.email || "").toLowerCase();
  const invitees = Array.isArray(meeting.calendar_invitees) ? meeting.calendar_invitees : [];

  // External invitees are the prospects. Fall back to every non-recorder
  // invitee when Fathom has not flagged anyone as external.
  const emailsOf = (list) =>
    list
      .map((i) => (i?.email || "").trim().toLowerCase())
      .filter((e) => e && e !== recorderEmail);
  let emails = emailsOf(invitees.filter((i) => i?.is_external));
  if (emails.length === 0) emails = emailsOf(invitees);

  const contactName =
    invitees.find((i) => (i?.email || "").toLowerCase() === emails[0])?.name || "";

  return {
    recordingId,
    url,
    shareUrl: meeting.share_url || null,
    title: meeting.meeting_title || meeting.title || null,
    recordedAt:
      toDate(meeting.recording_start_time) ||
      toDate(meeting.scheduled_start_time) ||
      toDate(meeting.created_at) ||
      new Date(),
    summary: meeting.default_summary?.markdown_formatted || null,
    emails: [...new Set(emails)],
    contactName,
  };
}

function closestBooking(bookings, when) {
  let best = null;
  let bestDelta = Infinity;
  for (const b of bookings) {
    const delta = Math.abs(new Date(b.booking_date).getTime() - when.getTime());
    if (delta < bestDelta) {
      best = b;
      bestDelta = delta;
    }
  }
  return best && bestDelta <= MATCH_WINDOW_MS ? best : null;
}

function emailRegexes(emails) {
  // Exact, case-insensitive match. Emails are escaped so "." etc. stay literal.
  return emails.map((e) => new RegExp(`^${e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"));
}

/**
 * Finds the booking a recording belongs to, creating one when the lead is known
 * but never had a booking recorded. Returns `{ booking, created }` or null when
 * no booking or lead in the account matches the invitees.
 */
async function findTargetBooking(accountId, meeting) {
  // A redelivery or a re-recording of the same call updates the same booking.
  if (meeting.recordingId) {
    const existing = await Booking.findOne({
      account_id: accountId,
      fathom_recording_id: meeting.recordingId,
    });
    if (existing) return { booking: existing, created: false };
  }

  if (meeting.emails.length === 0) return null;
  const regexes = emailRegexes(meeting.emails);
  const windowStart = new Date(meeting.recordedAt.getTime() - MATCH_WINDOW_MS);
  const windowEnd = new Date(meeting.recordedAt.getTime() + MATCH_WINDOW_MS);

  const byEmail = await Booking.find({
    account_id: accountId,
    email: { $in: regexes },
    booking_date: { $gte: windowStart, $lte: windowEnd },
    status: { $ne: "cancelled" },
  });
  const direct = closestBooking(byEmail, meeting.recordedAt);
  if (direct) return { booking: direct, created: false };

  const lead = await Lead.findOne({
    account_id: String(accountId),
    $or: [{ email: { $in: regexes } }, { emails: { $in: regexes } }],
  });
  if (!lead) return null;

  const leadBookings = await Booking.find({
    account_id: accountId,
    lead_id: lead._id,
    booking_date: { $gte: windowStart, $lte: windowEnd },
    status: { $ne: "cancelled" },
  });
  const viaLead = closestBooking(leadBookings, meeting.recordedAt);
  if (viaLead) return { booking: viaLead, created: false };

  // The call happened, so the lead was on a call even if no booking was
  // recorded for it (e.g. booked outside Calendly).
  const booking = await Booking.create({
    account_id: accountId,
    lead_id: lead._id,
    outbound_lead_id: lead.outbound_lead_id || null,
    source: lead.outbound_lead_id ? "outbound" : "inbound",
    contact_name:
      meeting.contactName || [lead.first_name, lead.last_name].filter(Boolean).join(" "),
    ig_username: lead.ig_username || null,
    email: meeting.emails[0],
    booking_date: meeting.recordedAt,
    status: "completed",
    completed_at: meeting.recordedAt,
  });
  return { booking, created: true };
}

/**
 * Attaches a Fathom recording (link + summary) to the matching booking.
 * `fetchSummary` is called when the payload carried no summary.
 * Returns the updated booking, or null when the call matched no one.
 */
async function attachFathomMeeting({ accountId, payload, fetchSummary }) {
  const meeting = normalizeFathomMeeting(payload);
  if (!meeting) {
    logger.info({ accountId }, "[fathom] Payload had no recording to attach");
    return null;
  }

  const target = await findTargetBooking(accountId, meeting);
  if (!target) {
    logger.info(
      { accountId, recordingId: meeting.recordingId, invitees: meeting.emails.length },
      "[fathom] No booking or lead matched the recording",
    );
    return null;
  }

  let summary = meeting.summary;
  if (!summary && meeting.recordingId && fetchSummary) {
    try {
      summary = await fetchSummary(meeting.recordingId);
    } catch (err) {
      logger.warn({ err: err.message, recordingId: meeting.recordingId }, "[fathom] Summary fetch failed");
    }
  }

  const update = {
    fathom_recording_id: meeting.recordingId,
    fathom_recording_url: meeting.url || meeting.shareUrl,
    fathom_share_url: meeting.shareUrl,
    fathom_title: meeting.title,
    fathom_recorded_at: meeting.recordedAt,
  };
  // Never wipe a summary we already have with an empty one.
  if (summary) update.fathom_summary = summary;

  const booking = await Booking.findByIdAndUpdate(target.booking._id, { $set: update }, { new: true });
  logger.info(
    { accountId, bookingId: booking._id, recordingId: meeting.recordingId, created: target.created },
    "[fathom] Recording attached to booking",
  );
  return booking;
}

module.exports = {
  verifyFathomSignature,
  normalizeFathomMeeting,
  attachFathomMeeting,
  MATCH_WINDOW_MS,
};
