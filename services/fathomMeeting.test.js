const mongoose = require("mongoose");
const crypto = require("crypto");
const { MongoMemoryServer } = require("mongodb-memory-server");

const Booking = require("../models/Booking");
const Lead = require("../models/Lead");
const {
  verifyFathomSignature,
  normalizeFathomMeeting,
  attachFathomMeeting,
} = require("./fathomMeeting");

const KEY_BYTES = Buffer.from("fathom-test-signing-key-32-bytes");
const SECRET = `whsec_${KEY_BYTES.toString("base64")}`;
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

function sign({ id = "msg_1", timestamp = Math.floor(NOW / 1000), body, key = KEY_BYTES }) {
  const sig = crypto
    .createHmac("sha256", key)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${sig}`,
  };
}

function meeting(overrides = {}) {
  return {
    title: "Strategy call",
    meeting_title: "Strategy call with Jane",
    recording_id: 123456,
    url: "https://fathom.video/calls/123456",
    share_url: "https://fathom.video/share/abc",
    recording_start_time: "2026-12-08T10:00:00Z",
    calendar_invitees: [
      { name: "Closer", email: "closer@agency.com", is_external: false },
      { name: "Jane Doe", email: "Jane@Prospect.com", is_external: true },
    ],
    recorded_by: { name: "Closer", email: "closer@agency.com" },
    default_summary: { template_name: "General", markdown_formatted: "## Summary\nGood fit." },
    ...overrides,
  };
}

describe("verifyFathomSignature", () => {
  const body = JSON.stringify({ hello: "world" });

  it("accepts a valid signature", () => {
    expect(verifyFathomSignature({ headers: sign({ body }), rawBody: Buffer.from(body), secret: SECRET, now: NOW })).toBe(true);
  });

  it("accepts when any of several signatures matches", () => {
    const headers = sign({ body });
    headers["webhook-signature"] = `v1,bm9wZQ== ${headers["webhook-signature"]}`;
    expect(verifyFathomSignature({ headers, rawBody: body, secret: SECRET, now: NOW })).toBe(true);
  });

  it("rejects a tampered body", () => {
    expect(verifyFathomSignature({ headers: sign({ body }), rawBody: body + " ", secret: SECRET, now: NOW })).toBe(false);
  });

  it("rejects a signature made with another key", () => {
    const headers = sign({ body, key: Buffer.from("another-key-another-key-another!!") });
    expect(verifyFathomSignature({ headers, rawBody: body, secret: SECRET, now: NOW })).toBe(false);
  });

  it("rejects a stale timestamp", () => {
    const headers = sign({ body, timestamp: Math.floor(NOW / 1000) - 301 });
    expect(verifyFathomSignature({ headers, rawBody: body, secret: SECRET, now: NOW })).toBe(false);
  });

  it("rejects missing headers and malformed signatures without throwing", () => {
    expect(verifyFathomSignature({ headers: {}, rawBody: body, secret: SECRET, now: NOW })).toBe(false);
    const headers = { ...sign({ body }), "webhook-signature": "v1,short" };
    expect(verifyFathomSignature({ headers, rawBody: body, secret: SECRET, now: NOW })).toBe(false);
  });
});

describe("normalizeFathomMeeting", () => {
  it("extracts external invitee emails, lowercased, excluding the recorder", () => {
    const m = normalizeFathomMeeting(meeting());
    expect(m.emails).toEqual(["jane@prospect.com"]);
    expect(m.recordingId).toBe("123456");
    expect(m.title).toBe("Strategy call with Jane");
    expect(m.summary).toContain("Good fit");
    expect(m.contactName).toBe("Jane Doe");
  });

  it("falls back to non-recorder invitees when none are flagged external", () => {
    const m = normalizeFathomMeeting(
      meeting({
        calendar_invitees: [
          { email: "closer@agency.com", is_external: false },
          { email: "bob@x.com", is_external: false },
        ],
      }),
    );
    expect(m.emails).toEqual(["bob@x.com"]);
  });

  it("returns null when there is no recording", () => {
    expect(normalizeFathomMeeting({ title: "x" })).toBeNull();
    expect(normalizeFathomMeeting(null)).toBeNull();
  });
});

describe("attachFathomMeeting", () => {
  let mongoServer;
  const accountId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  afterEach(async () => {
    await Booking.deleteMany({});
    await Lead.deleteMany({});
  });

  it("attaches to the booking with the invitee's email closest to the call", async () => {
    const near = await Booking.create({
      account_id: accountId,
      email: "jane@prospect.com",
      booking_date: new Date("2026-12-08T10:00:00Z"),
    });
    await Booking.create({
      account_id: accountId,
      email: "jane@prospect.com",
      booking_date: new Date("2026-12-04T10:00:00Z"),
    });

    const result = await attachFathomMeeting({ accountId, payload: meeting() });

    expect(String(result._id)).toBe(String(near._id));
    expect(result.fathom_recording_url).toBe("https://fathom.video/calls/123456");
    expect(result.fathom_share_url).toBe("https://fathom.video/share/abc");
    expect(result.fathom_summary).toContain("Good fit");
    expect(result.fathom_recording_id).toBe("123456");
  });

  it("ignores bookings in other accounts", async () => {
    await Booking.create({
      account_id: new mongoose.Types.ObjectId(),
      email: "jane@prospect.com",
      booking_date: new Date("2026-12-08T10:00:00Z"),
    });
    expect(await attachFathomMeeting({ accountId, payload: meeting() })).toBeNull();
  });

  it("falls back to the lead's booking when the booking has no email", async () => {
    const lead = await Lead.create({ account_id: String(accountId), emails: ["jane@prospect.com"] });
    const booking = await Booking.create({
      account_id: accountId,
      lead_id: lead._id,
      booking_date: new Date("2026-12-07T15:00:00Z"),
    });

    const result = await attachFathomMeeting({ accountId, payload: meeting() });
    expect(String(result._id)).toBe(String(booking._id));
  });

  it("creates a completed booking when the lead has none", async () => {
    const lead = await Lead.create({ account_id: String(accountId), email: "jane@prospect.com" });

    const result = await attachFathomMeeting({ accountId, payload: meeting() });

    expect(String(result.lead_id)).toBe(String(lead._id));
    expect(result.status).toBe("completed");
    expect(result.contact_name).toBe("Jane Doe");
    expect(result.fathom_title).toBe("Strategy call with Jane");
  });

  it("is idempotent on redelivery", async () => {
    await Lead.create({ account_id: String(accountId), email: "jane@prospect.com" });
    await attachFathomMeeting({ accountId, payload: meeting() });
    await attachFathomMeeting({ accountId, payload: meeting() });
    expect(await Booking.countDocuments({ account_id: accountId })).toBe(1);
  });

  it("fetches the summary when the payload has none", async () => {
    await Lead.create({ account_id: String(accountId), email: "jane@prospect.com" });
    const fetchSummary = jest.fn().mockResolvedValue("Fetched summary");

    const result = await attachFathomMeeting({
      accountId,
      payload: meeting({ default_summary: null }),
      fetchSummary,
    });

    expect(fetchSummary).toHaveBeenCalledWith("123456");
    expect(result.fathom_summary).toBe("Fetched summary");
  });

  it("still attaches the link when the summary fetch fails", async () => {
    await Lead.create({ account_id: String(accountId), email: "jane@prospect.com" });
    const result = await attachFathomMeeting({
      accountId,
      payload: meeting({ default_summary: null }),
      fetchSummary: jest.fn().mockRejectedValue(new Error("boom")),
    });
    expect(result.fathom_recording_url).toBeTruthy();
    expect(result.fathom_summary).toBeNull();
  });

  it("returns null when nobody matches", async () => {
    expect(await attachFathomMeeting({ accountId, payload: meeting() })).toBeNull();
    expect(await Booking.countDocuments({})).toBe(0);
  });

  it("does not match an email that merely contains the invitee's", async () => {
    await Lead.create({ account_id: String(accountId), email: "xjane@prospect.com" });
    expect(await attachFathomMeeting({ accountId, payload: meeting() })).toBeNull();
  });
});
