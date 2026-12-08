const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const request = require("supertest");

jest.mock("../services/fathomClient", () => {
  const actual = jest.requireActual("../services/fathomClient");
  return {
    ...actual,
    createWebhook: jest.fn(),
    deleteWebhook: jest.fn(),
  };
});

const Account = require("../models/Account");
const Booking = require("../models/Booking");
const fathomClient = require("../services/fathomClient");
const fathomRouter = require("./fathom");

let mongoServer;
let app;
let accountId;

beforeAll(async () => {
  process.env.PUBLIC_SERVER_URL = "https://crm.test";
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.account = { _id: accountId };
    next();
  });
  app.use("/api/fathom", fathomRouter);
});

afterAll(async () => {
  delete process.env.PUBLIC_SERVER_URL;
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await Account.deleteMany({});
  await Booking.deleteMany({});
  const account = await Account.create({ name: "Test" });
  accountId = account._id;
  fathomClient.createWebhook.mockResolvedValue({ id: "wh_new", secret: "whsec_abc" });
  fathomClient.deleteWebhook.mockResolvedValue(undefined);
});

describe("GET /api/fathom/status", () => {
  it("reports disconnected without exposing the key", async () => {
    const res = await request(app).get("/api/fathom/status");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      connected: false,
      has_api_key: false,
      webhook_url: `https://crm.test/fathom-webhook/${accountId}`,
      recordings_attached: 0,
    });
    expect(JSON.stringify(res.body)).not.toContain("api_key\":\"");
  });

  it("counts attached recordings when connected", async () => {
    await Account.updateOne({ _id: accountId }, { $set: { "fathom.enabled": true, "fathom.api_key": "k" } });
    await Booking.create({ account_id: accountId, booking_date: new Date(), fathom_recording_url: "https://fathom.video/calls/1" });
    await Booking.create({ account_id: accountId, booking_date: new Date() });
    const res = await request(app).get("/api/fathom/status");
    expect(res.body.connected).toBe(true);
    expect(res.body.recordings_attached).toBe(1);
  });
});

describe("POST /api/fathom/connect", () => {
  it("registers the webhook and stores the connection", async () => {
    const res = await request(app).post("/api/fathom/connect").send({ api_key: "fathom-key-1234567890" });
    expect(res.status).toBe(200);
    expect(fathomClient.createWebhook).toHaveBeenCalledWith({
      apiKey: "fathom-key-1234567890",
      url: `https://crm.test/fathom-webhook/${accountId}`,
    });
    const account = await Account.findById(accountId).lean();
    expect(account.fathom).toMatchObject({ enabled: true, webhook_id: "wh_new" });
    expect(account.fathom.webhook_secret).toBeTruthy();
  });

  it("deletes the previous webhook on reconnect", async () => {
    await Account.updateOne(
      { _id: accountId },
      { $set: { "fathom.api_key": "old-key", "fathom.webhook_id": "wh_old", "fathom.enabled": true } },
    );
    await request(app).post("/api/fathom/connect").send({ api_key: "fathom-key-1234567890" });
    expect(fathomClient.deleteWebhook).toHaveBeenCalledWith({ apiKey: "old-key", webhookId: "wh_old" });
  });

  it("stores nothing when Fathom rejects the key", async () => {
    fathomClient.createWebhook.mockRejectedValue(new fathomClient.FathomApiError(401, "The Fathom API key is invalid or expired."));
    const res = await request(app).post("/api/fathom/connect").send({ api_key: "bad-key-1234567890" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/invalid/);
    const account = await Account.findById(accountId).lean();
    expect(account.fathom?.enabled).toBeFalsy();
  });

  it("validates the key", async () => {
    const res = await request(app).post("/api/fathom/connect").send({ api_key: "x" });
    expect(res.status).toBe(400);
    expect(fathomClient.createWebhook).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/fathom", () => {
  it("deletes the webhook upstream and clears the connection", async () => {
    await Account.updateOne(
      { _id: accountId },
      { $set: { "fathom.api_key": "k", "fathom.webhook_id": "wh_1", "fathom.webhook_secret": "s", "fathom.enabled": true } },
    );
    const res = await request(app).delete("/api/fathom");
    expect(res.status).toBe(200);
    expect(fathomClient.deleteWebhook).toHaveBeenCalledWith({ apiKey: "k", webhookId: "wh_1" });
    const account = await Account.findById(accountId).lean();
    expect(account.fathom).toMatchObject({ enabled: false, api_key: null, webhook_secret: null });
  });

  it("still disconnects when the upstream delete fails", async () => {
    await Account.updateOne(
      { _id: accountId },
      { $set: { "fathom.api_key": "k", "fathom.webhook_id": "wh_1", "fathom.enabled": true } },
    );
    fathomClient.deleteWebhook.mockRejectedValue(new Error("down"));
    const res = await request(app).delete("/api/fathom");
    expect(res.status).toBe(200);
    expect((await Account.findById(accountId).lean()).fathom.enabled).toBe(false);
  });
});
