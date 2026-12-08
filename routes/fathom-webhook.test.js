const express = require("express");
const mongoose = require("mongoose");
const crypto = require("crypto");
const { MongoMemoryServer } = require("mongodb-memory-server");
const request = require("supertest");

jest.mock("../services/fathomMeeting", () => {
  const actual = jest.requireActual("../services/fathomMeeting");
  return { ...actual, attachFathomMeeting: jest.fn().mockResolvedValue(null) };
});

const Account = require("../models/Account");
const { attachFathomMeeting } = require("../services/fathomMeeting");
const fathomWebhookRouter = require("./fathom-webhook");

const KEY_BYTES = Buffer.from("fathom-test-signing-key-32-bytes");
const SECRET = `whsec_${KEY_BYTES.toString("base64")}`;

let mongoServer;
let app;
let accountId;

function headersFor(raw, key = KEY_BYTES) {
  const id = "msg_1";
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac("sha256", key).update(`${id}.${ts}.${raw}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
}

function post(id, payload, headers) {
  const raw = JSON.stringify(payload);
  return request(app)
    .post(`/fathom-webhook/${id}`)
    .set("Content-Type", "application/json")
    .set(headers || headersFor(raw))
    .send(raw);
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  app = express();
  app.use(
    "/fathom-webhook",
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
    fathomWebhookRouter,
  );
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await Account.deleteMany({});
  const account = await Account.create({
    name: "Test",
    fathom: { api_key: "key", webhook_id: "wh_1", webhook_secret: SECRET, enabled: true },
  });
  accountId = String(account._id);
});

const payload = { recording_id: 1, url: "https://fathom.video/calls/1" };

it("accepts a signed delivery and attaches the meeting", async () => {
  const res = await post(accountId, payload);
  expect(res.status).toBe(200);
  await new Promise((r) => setImmediate(r));
  expect(attachFathomMeeting).toHaveBeenCalledWith(
    expect.objectContaining({ payload, fetchSummary: expect.any(Function) }),
  );
  expect(String(attachFathomMeeting.mock.calls[0][0].accountId)).toBe(accountId);
});

it("rejects a bad signature", async () => {
  const raw = JSON.stringify(payload);
  const res = await post(accountId, payload, headersFor(raw, Buffer.from("wrong-key-wrong-key-wrong-key-!!")));
  expect(res.status).toBe(401);
  expect(attachFathomMeeting).not.toHaveBeenCalled();
});

it("404s for an invalid or unknown account", async () => {
  expect((await post("not-an-id", payload)).status).toBe(404);
  expect((await post(String(new mongoose.Types.ObjectId()), payload)).status).toBe(404);
});

it("404s when the account has disconnected Fathom", async () => {
  await Account.updateOne({ _id: accountId }, { $set: { "fathom.enabled": false } });
  expect((await post(accountId, payload)).status).toBe(404);
  expect(attachFathomMeeting).not.toHaveBeenCalled();
});
