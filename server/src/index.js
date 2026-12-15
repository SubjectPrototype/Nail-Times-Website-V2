const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { z } = require("zod");

const { connectDb } = require("./db");
const {
  sendBookingEmails,
  sendAdminOtpEmail,
  sendBookingConfirmedEmail,
  sendBookingCancelledEmail,
  sendAdminInboundMessageEmail,
  sendGiftCardReceiptEmail,
} = require("./email");
const { requireAdmin, requireGiftCardAccess } = require("./middleware/auth");
const Appointment = require("./models/Appointment");
const AdminOtp = require("./models/AdminOtp");
const Message = require("./models/Message");
const AdminContact = require("./models/AdminContact");
const GiftCard = require("./models/GiftCard");
const PrintJob = require("./models/PrintJob");

const app = express();
app.set("trust proxy", true);

const port = process.env.PORT || 4000;
const clientOrigin = process.env.CLIENT_ORIGIN || "http://localhost:3000";
const clientOrigins = Array.from(
  new Set(
    [clientOrigin, "http://localhost:3000", "http://127.0.0.1:3000"]
      .join(",")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  )
);
const adminEmail = process.env.ADMIN_EMAIL;
const adminPasswordHash = process.env.ADMIN_PASSWORD_HASH;
const defaultAppointmentMinutes = Number(process.env.DEFAULT_APPOINTMENT_MINUTES || 60);
const admin2faEnabled = String(process.env.ADMIN_2FA_ENABLED || "false").toLowerCase() === "true";
const businessTimeZone = process.env.BUSINESS_TIMEZONE || "America/Chicago";
const appPublicUrl = process.env.APP_PUBLIC_URL || clientOrigin;
const bookingCancelTokenTtl = process.env.BOOKING_CANCEL_TOKEN_TTL || "30d";
const twilioAccountSid = process.env.TWILIO_ACCOUNT_SID;
const twilioAuthToken = process.env.TWILIO_AUTH_TOKEN;
const twilioFromNumber = process.env.TWILIO_PHONE_NUMBER;
const twilioWebhookBaseUrl = process.env.TWILIO_WEBHOOK_BASE_URL;
const adminNotifyPhone = process.env.ADMIN_NOTIFY_PHONE;
const adminChatPresenceTtlMs = Number(process.env.ADMIN_CHAT_PRESENCE_TTL_MS || 60000);
const activeAdminChats = new Map();
const validateTwilioWebhook = String(process.env.TWILIO_VALIDATE_WEBHOOK || "true").toLowerCase() !== "false";
const technicianPoolSize = Number(process.env.TECHNICIAN_POOL_SIZE || 6);
const printBridgeToken = String(process.env.PRINT_BRIDGE_TOKEN || "").trim();
const giftCardWorkerPin = String(process.env.GIFTCARD_WORKER_PIN || "").trim();

if (!process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET is required");
}

if (!adminEmail || !adminPasswordHash) {
  throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD_HASH are required");
}

function normalizePhoneNumber(input) {
  if (!input) {
    return "";
  }

  const trimmed = String(input).trim();
  if (!trimmed) {
    return "";
  }

  if (trimmed.startsWith("+")) {
    return `+${trimmed.slice(1).replace(/\D/g, "")}`;
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  return digits ? `+${digits}` : "";
}

function requirePrintBridge(req, res, next) {
  if (!printBridgeToken) {
    return res.status(503).json({ error: "Print bridge is not configured" });
  }

  const receivedToken = String(req.headers["x-print-bridge-token"] || "");
  const expectedBuffer = Buffer.from(printBridgeToken, "utf8");
  const receivedBuffer = Buffer.from(receivedToken, "utf8");
  if (expectedBuffer.length !== receivedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)) {
    return res.status(401).json({ error: "Invalid print bridge token" });
  }

  return next();
}

function buildTwilioSignature(url, params, authToken) {
  const sortedKeys = Object.keys(params || {}).sort();
  const data = sortedKeys.reduce((acc, key) => `${acc}${key}${params[key] ?? ""}`, url);

  return crypto.createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

function getTwilioValidationUrls(req) {
  const urls = [];
  const base = (twilioWebhookBaseUrl || "").trim().replace(/\/+$/, "");
  const path = req.path || "";

  if (base) {
    // Support either:
    // 1) TWILIO_WEBHOOK_BASE_URL as origin/base (e.g. https://api.example.com)
    // 2) TWILIO_WEBHOOK_BASE_URL as full webhook URL (e.g. https://api.example.com/api/twilio/webhook)
    if (base.endsWith(path)) {
      urls.push(base);
    } else {
      urls.push(`${base}${path.startsWith("/") ? "" : "/"}${path}`);
    }

    if (base.startsWith("http://")) {
      const httpsBase = `https://${base.slice("http://".length)}`;
      if (httpsBase.endsWith(path)) {
        urls.push(httpsBase);
      } else {
        urls.push(`${httpsBase}${path.startsWith("/") ? "" : "/"}${path}`);
      }
    } else if (base.startsWith("https://")) {
      const httpBase = `http://${base.slice("https://".length)}`;
      if (httpBase.endsWith(path)) {
        urls.push(httpBase);
      } else {
        urls.push(`${httpBase}${path.startsWith("/") ? "" : "/"}${path}`);
      }
    }
  }

  const forwardedProto = String(req.get("x-forwarded-proto") || "").split(",")[0].trim();
  const protocolCandidates = Array.from(
    new Set([forwardedProto, req.protocol, "https", "http"].filter(Boolean))
  );
  const host = req.get("host");

  if (host) {
    for (const proto of protocolCandidates) {
      urls.push(`${proto}://${host}${req.originalUrl || req.path || ""}`);
      urls.push(`${proto}://${host}${req.path || ""}`);
    }
  }

  return Array.from(new Set(urls.filter(Boolean)));
}

function isValidTwilioWebhook(req) {
  if (!validateTwilioWebhook) {
    return true;
  }

  if (!twilioAuthToken || !twilioWebhookBaseUrl) {
    return true;
  }

  const signature = req.headers["x-twilio-signature"];
  if (!signature) {
    return false;
  }

  const receivedBuffer = Buffer.from(String(signature), "utf8");
  const candidateUrls = getTwilioValidationUrls(req);

  for (const url of candidateUrls) {
    const expected = buildTwilioSignature(url, req.body || {}, twilioAuthToken);
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (expectedBuffer.length !== receivedBuffer.length) {
      continue;
    }
    if (crypto.timingSafeEqual(expectedBuffer, receivedBuffer)) {
      return true;
    }
  }

  return false;
}

function sendTwilioEmptyResponse(res) {
  return res.status(200).type("text/xml").send("<Response></Response>");
}

function parseTwilioMedia(body) {
  const count = Number(body?.NumMedia || 0);
  if (!Number.isFinite(count) || count <= 0) {
    return [];
  }

  const media = [];
  for (let i = 0; i < count; i += 1) {
    const url = String(body?.[`MediaUrl${i}`] || "").trim();
    if (!url) {
      continue;
    }
    media.push({
      url,
      content_type: String(body?.[`MediaContentType${i}`] || "").trim() || undefined,
    });
  }
  return media;
}

function requireTwilioCredentials() {
  if (!twilioAccountSid || !twilioAuthToken || !twilioFromNumber) {
    throw new Error("TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER are required");
  }
}

async function sendSmsWithTwilio({ to, body }) {
  requireTwilioCredentials();

  const normalizedTo = normalizePhoneNumber(to);
  if (!normalizedTo) {
    throw new Error("Invalid recipient phone number");
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${twilioAccountSid}/Messages.json`;
  const params = new URLSearchParams({
    To: normalizedTo,
    From: twilioFromNumber,
    Body: body,
  });

  const auth = Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString("base64");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload.message || payload.error_message || "Twilio send failed";
    throw new Error(message);
  }

  return payload;
}

function formatBookingDateTime(dateInput) {
  return new Date(dateInput).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: businessTimeZone,
  });
}

function buildBookingCancelToken(bookingId) {
  return jwt.sign(
    {
      booking_id: String(bookingId),
      kind: "booking_cancel",
    },
    process.env.JWT_SECRET,
    { expiresIn: bookingCancelTokenTtl }
  );
}

function buildBookingCancelUrl(bookingId) {
  const base = String(appPublicUrl || "").trim().replace(/\/+$/, "");
  if (!base) {
    return "";
  }

  return `${base}/booking/cancel/${buildBookingCancelToken(bookingId)}`;
}

function verifyBookingCancelToken(token) {
  const payload = jwt.verify(token, process.env.JWT_SECRET);
  if (!payload || payload.kind !== "booking_cancel" || !payload.booking_id) {
    throw new Error("Invalid cancel token");
  }

  return String(payload.booking_id);
}

function toServiceSummary(booking) {
  if (Array.isArray(booking.selected_services) && booking.selected_services.length > 0) {
    return booking.selected_services.map((item) => item.name).join(", ");
  }
  return booking.service || "your service";
}

function getRequestedTechnicians(selectedServices) {
  if (!Array.isArray(selectedServices)) {
    return [];
  }

  return Array.from(
    new Set(
      selectedServices
        .map((item) => String(item?.technician || "").trim())
        .filter((name) => name && name.toLowerCase() !== "any")
    )
  );
}

function getBookingTechnicians(selectedServices) {
  if (!Array.isArray(selectedServices)) {
    return [];
  }

  return Array.from(
    new Set(
      selectedServices
        .map((item) => String(item?.technician || "").trim())
        .filter(Boolean)
    )
  );
}

function getServiceDurationMinutes(item) {
  const duration = Number(item?.duration_minutes ?? item?.durationMinutes ?? 0);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function sumDurationForTechnician(selectedServices, technicianName) {
  if (!Array.isArray(selectedServices) || !technicianName) {
    return 0;
  }

  const target = String(technicianName).toLowerCase();
  return selectedServices.reduce((total, item) => {
    const tech = String(item?.technician || "").trim().toLowerCase();
    if (!tech) {
      return total;
    }
    if (tech === target) {
      return total + getServiceDurationMinutes(item);
    }
    if (tech === "any") {
      return total + getServiceDurationMinutes(item);
    }
    return total;
  }, 0);
}

function getTotalBookingDurationMinutes(booking, fallbackMinutes) {
  const duration = Number(booking?.duration_minutes ?? fallbackMinutes);
  return Number.isFinite(duration) && duration > 0 ? duration : fallbackMinutes;
}

function getBookingDurationForTechnician(booking, technicianName, fallbackMinutes) {
  if (!technicianName) {
    return getTotalBookingDurationMinutes(booking, fallbackMinutes);
  }

  if (bookingHasNoTechnicianInfo(booking.selected_services) || bookingHasAnyTechnician(booking.selected_services)) {
    return getTotalBookingDurationMinutes(booking, fallbackMinutes);
  }

  const sum = sumDurationForTechnician(booking.selected_services, technicianName);
  return sum > 0 ? sum : 0;
}

function buildBookingSegments(booking, fallbackMinutes) {
  const start = new Date(booking.start_time);
  if (Number.isNaN(start.getTime())) {
    return [];
  }

  if (Array.isArray(booking.selected_services) && booking.selected_services.length > 0) {
    let offsetMinutes = 0;
    const segments = [];
    booking.selected_services.forEach((item) => {
      const minutes = getServiceDurationMinutes(item);
      if (!minutes || minutes <= 0) {
        return;
      }
      const tech = String(item?.technician || "any").trim() || "any";
      const segmentStart = new Date(start.getTime() + offsetMinutes * 60 * 1000);
      const segmentEnd = new Date(segmentStart.getTime() + minutes * 60 * 1000);
      segments.push({
        start_time: segmentStart,
        end_time: segmentEnd,
        technician: tech,
      });
      offsetMinutes += minutes;
    });
    return segments;
  }

  const totalMinutes = getTotalBookingDurationMinutes(booking, fallbackMinutes);
  if (!totalMinutes || totalMinutes <= 0) {
    return [];
  }

  return [
    {
      start_time: start,
      end_time: new Date(start.getTime() + totalMinutes * 60 * 1000),
      technician: "any",
    },
  ];
}

function bookingHasAnyTechnician(selectedServices) {
  return getBookingTechnicians(selectedServices).some((name) => name.toLowerCase() === "any");
}

function bookingHasNoTechnicianInfo(selectedServices) {
  return !Array.isArray(selectedServices) || selectedServices.length === 0;
}

function overlapsSpecificTechnician(existingSelectedServices, requestedTechnicians) {
  if (!Array.isArray(requestedTechnicians) || requestedTechnicians.length === 0) {
    return false;
  }

  if (bookingHasNoTechnicianInfo(existingSelectedServices) || bookingHasAnyTechnician(existingSelectedServices)) {
    return true;
  }

  const existingTechnicians = getBookingTechnicians(existingSelectedServices).map((name) => name.toLowerCase());
  return requestedTechnicians.some((name) => existingTechnicians.includes(String(name).toLowerCase()));
}

function buildAtCapacityRanges(appointments, windowStart, windowEnd, capacity) {
  const events = [];
  appointments.forEach((appointment) => {
    const start = new Date(appointment.start_time);
    const end = new Date(appointment.effective_end_time || appointment.end_time);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= windowStart || start >= windowEnd) {
      return;
    }

    const clippedStart = start > windowStart ? start : windowStart;
    const clippedEnd = end < windowEnd ? end : windowEnd;
    events.push({ t: clippedStart, delta: 1 });
    events.push({ t: clippedEnd, delta: -1 });
  });

  events.sort((a, b) => {
    const diff = a.t.getTime() - b.t.getTime();
    if (diff !== 0) return diff;
    return a.delta - b.delta;
  });

  const ranges = [];
  let active = 0;
  let prev = windowStart;
  let i = 0;
  while (i < events.length) {
    const currentTime = events[i].t;
    if (currentTime > prev && active >= capacity) {
      ranges.push({ start_time: new Date(prev), end_time: new Date(currentTime) });
    }

    let deltaSum = 0;
    while (i < events.length && events[i].t.getTime() === currentTime.getTime()) {
      deltaSum += events[i].delta;
      i += 1;
    }

    active += deltaSum;
    prev = currentTime;
  }

  if (windowEnd > prev && active >= capacity) {
    ranges.push({ start_time: new Date(prev), end_time: new Date(windowEnd) });
  }

  return ranges;
}

async function logOutboundSms({ booking, body, twilioSid, twilioStatus }) {
  const to = normalizePhoneNumber(booking.customer_phone);
  if (!to) {
    return;
  }

  await Message.create({
    customer_phone: to,
    customer_name: booking.customer_name || undefined,
    direction: "outbound",
    body,
    twilio_message_sid: twilioSid || undefined,
    twilio_status: twilioStatus || undefined,
    read_at: new Date(),
  });
}

async function sendBookingSmsNotification({ booking, body }) {
  const to = normalizePhoneNumber(booking.customer_phone);
  if (!to || !body) {
    return;
  }

  try {
    const sent = await sendSmsWithTwilio({ to, body });
    await logOutboundSms({
      booking,
      body,
      twilioSid: sent.sid,
      twilioStatus: sent.status,
    });
  } catch (error) {
    console.error("Failed to send booking SMS notification", error.message || error);
  }
}

async function sendAdminBookingSmsNotification({ booking }) {
  const to = normalizePhoneNumber(adminNotifyPhone);
  if (!to) {
    return;
  }

  const adminNotes = String(booking.notes || "").replace(/\s+/g, " ").trim();
  const body =
    `New booking request: ${booking.customer_name} ` +
    `(${booking.customer_phone || booking.customer_email}) ` +
    `for ${formatBookingDateTime(booking.start_time)}. ` +
    `Services: ${toServiceSummary(booking)}.` +
    (adminNotes ? ` Notes: ${adminNotes.slice(0, 240)}.` : "");

  try {
    await sendSmsWithTwilio({ to, body });
  } catch (error) {
    console.error("Failed to send admin booking SMS notification", error.message || error);
  }
}

function clearExpiredAdminChatPresence() {
  const now = Date.now();
  for (const [phone, updatedAt] of activeAdminChats.entries()) {
    if (now - updatedAt > adminChatPresenceTtlMs) {
      activeAdminChats.delete(phone);
    }
  }
}

function setAdminActiveChat(phone) {
  clearExpiredAdminChatPresence();
  for (const key of activeAdminChats.keys()) {
    if (key !== phone) {
      activeAdminChats.delete(key);
    }
  }

  if (phone) {
    activeAdminChats.set(phone, Date.now());
  }
}

function clearAdminActiveChat(phone) {
  clearExpiredAdminChatPresence();
  if (phone) {
    activeAdminChats.delete(phone);
  }
}

function isAdminViewingChat(phone) {
  clearExpiredAdminChatPresence();
  return Boolean(phone && activeAdminChats.has(phone));
}

async function sendAdminIncomingMessageNotification({ from, customerName, body }) {
  const to = normalizePhoneNumber(adminNotifyPhone);
  if (!to) {
    return;
  }

  const preview = String(body || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const label = customerName || from;
  const text = `New customer text from ${label} (${from}): ${preview}`;

  try {
    await sendSmsWithTwilio({ to, body: text });
  } catch (error) {
    console.error("Failed to send admin inbound SMS notification", error.message || error);
  }
}

async function getMessageThreadName(phone) {
  const latestNamedMessage = await Message.findOne({
    customer_phone: phone,
    customer_name: { $exists: true, $ne: "" },
  })
    .sort({ created_at: -1 })
    .lean();

  return latestNamedMessage?.customer_name || "";
}

async function getBookingCustomerName(phone) {
  const target = normalizePhoneNumber(phone);
  if (!target) {
    return "";
  }

  const appointments = await Appointment.find({
    customer_phone: { $exists: true, $ne: "" },
    customer_name: { $exists: true, $ne: "" },
  })
    .sort({ created_at: -1 })
    .select({ customer_name: 1, customer_phone: 1 })
    .lean();

  const matched = appointments.find((appointment) => {
    const normalized = normalizePhoneNumber(appointment.customer_phone);
    return normalized && normalized === target;
  });

  return matched?.customer_name || "";
}

async function getThreadName(phone) {
  const messageName = await getMessageThreadName(phone);
  if (messageName) {
    return messageName;
  }

  const bookingName = await getBookingCustomerName(phone);
  if (bookingName) {
    return bookingName;
  }

  const contact = await AdminContact.findOne({ customer_phone: phone }).lean();
  return contact?.customer_name || "";
}

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }

      if (clientOrigins.includes(origin)) {
        return callback(null, true);
      }

      const isLanOrigin = /^http:\/\/(?:10|192\.168|172\.(?:1[6-9]|2\d|3[0-1]))(?:\.\d{1,3}){2}:\d+$/.test(origin);
      if (isLanOrigin) {
        return callback(null, true);
      }

      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

async function ensureAppointmentIndexes() {
  try {
    const indexes = await Appointment.collection.indexes();
    const startTimeIndex = indexes.find((index) => index.name === "start_time_1");

    if (startTimeIndex?.unique) {
      await Appointment.collection.dropIndex("start_time_1");
      await Appointment.collection.createIndex({ start_time: 1 });
      console.log("Updated appointments.start_time index to non-unique");
    }
  } catch (error) {
    console.error("Failed to verify appointment indexes:", error.message || error);
  }
}

function oneYearAfter(date) {
  const value = new Date(date || Date.now());
  value.setUTCFullYear(value.getUTCFullYear() + 1);
  return value;
}

async function expireGiftCards() {
  return GiftCard.updateMany(
    { expires_at: { $lte: new Date() }, status: { $ne: "expired" } },
    { $set: { status: "expired" } }
  );
}

async function initializeGiftCardExpirations() {
  const cardsWithoutExpiration = await GiftCard.find(
    { $or: [{ expires_at: { $exists: false } }, { expires_at: null }] },
    { _id: 1, created_at: 1 }
  ).lean();

  if (cardsWithoutExpiration.length > 0) {
    await GiftCard.bulkWrite(
      cardsWithoutExpiration.map((card) => ({
        updateOne: {
          filter: { _id: card._id },
          update: { $set: { expires_at: oneYearAfter(card.created_at) } },
        },
      }))
    );
  }

  const cardsWithoutReceipt = await GiftCard.find(
    {
      $or: [
        { receipt_number: { $exists: false } },
        { receipt_number: null },
        { issued_amount_cents: { $exists: false } },
      ],
    },
    { _id: 1, code: 1, transactions: 1 }
  ).lean();

  if (cardsWithoutReceipt.length > 0) {
    await GiftCard.bulkWrite(
      cardsWithoutReceipt.map((card) => {
        const initialTransaction = (card.transactions || []).find(
          (transaction) => transaction.type === "credit" && transaction.note === "Initial balance"
        );
        return {
          updateOne: {
            filter: { _id: card._id },
            update: {
              $set: {
                receipt_number: `R-${card.code}`,
                issued_amount_cents: Number(initialTransaction?.amount_cents || 0),
              },
            },
          },
        };
      })
    );
  }

  await expireGiftCards();
}

connectDb()
  .then(async () => {
    await ensureAppointmentIndexes();
    await initializeGiftCardExpirations();
    const giftCardExpirationTimer = setInterval(() => {
      expireGiftCards().catch((error) => {
        console.error("Failed to update expired gift cards:", error.message || error);
      });
    }, 60 * 60 * 1000);
    giftCardExpirationTimer.unref();
  })
  .catch((error) => {
    console.error("Failed to connect to MongoDB", error);
    process.exit(1);
  });

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.post("/api/twilio/webhook", async (req, res) => {
  if (!isValidTwilioWebhook(req)) {
    console.warn("Rejected Twilio webhook due to signature mismatch", {
      configuredBase: twilioWebhookBaseUrl || "(not set)",
      path: req.path,
      host: req.get("host"),
    });
    return res.status(401).type("text/plain").send("Unauthorized");
  }

  try {
    const from = normalizePhoneNumber(req.body.From);
    const textBody = String(req.body.Body || "").trim();
    const media = parseTwilioMedia(req.body);
    const body = textBody || (media.length > 0 ? `[Media message: ${media.length} attachment${media.length > 1 ? "s" : ""}]` : "");
    const incomingName = String(req.body.ProfileName || req.body.FromCity || "").trim();
    const existingName = from ? await getThreadName(from) : "";
    const customerName = existingName || incomingName || undefined;

    if (!from || !body) {
      return sendTwilioEmptyResponse(res);
    }

    await Message.create({
      customer_phone: from,
      customer_name: customerName,
      direction: "inbound",
      body,
      media,
      twilio_message_sid: req.body.MessageSid || undefined,
      twilio_status: req.body.MessageStatus || undefined,
    });

    if (!isAdminViewingChat(from)) {
      await sendAdminIncomingMessageNotification({ from, customerName, body });
      try {
        await sendAdminInboundMessageEmail({ from, customerName, body });
      } catch (error) {
        console.error("Failed to send admin inbound email notification", error.message || error);
      }
    }

    console.log("Twilio inbound message saved", {
      from,
      sid: req.body.MessageSid || undefined,
      notified_admin: !isAdminViewingChat(from),
    });

    return sendTwilioEmptyResponse(res);
  } catch (error) {
    console.error("Twilio webhook processing failed", error);
    return res.status(500).type("text/plain").send("Server error");
  }
});

app.post("/api/giftcard/login", (req, res) => {
  if (!giftCardWorkerPin) {
    return res.status(503).json({ error: "Worker gift-card access is not configured" });
  }

  const parsed = z.object({ pin: z.string().trim().min(4).max(64) }).safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Enter the worker PIN" });
  }

  const expectedBuffer = Buffer.from(giftCardWorkerPin, "utf8");
  const receivedBuffer = Buffer.from(parsed.data.pin, "utf8");
  const pinMatches = expectedBuffer.length === receivedBuffer.length
    && crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
  if (!pinMatches) {
    return res.status(401).json({ error: "Incorrect worker PIN" });
  }

  const token = jwt.sign({ role: "giftcard-worker" }, process.env.JWT_SECRET, { expiresIn: "12h" });
  return res.json({ token });
});

app.post("/api/admin/login/init", async (req, res) => {
  const schema = z.object({
    email: z.string().email(),
    password: z.string().min(6),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const { email, password } = parsed.data;

  if (email !== adminEmail) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  const ok = await bcrypt.compare(password, adminPasswordHash);
  if (!ok) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  if (!admin2faEnabled) {
    const token = jwt.sign({ email, role: "admin" }, process.env.JWT_SECRET, { expiresIn: "12h" });
    return res.json({ token, requires_2fa: false });
  }

  const code = `${Math.floor(100000 + Math.random() * 900000)}`;
  const codeHash = await bcrypt.hash(code, 12);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await AdminOtp.create({
    email,
    code_hash: codeHash,
    expires_at: expiresAt,
  });

  await sendAdminOtpEmail({ email, code });

  return res.json({ ok: true, requires_2fa: true });
});

app.post("/api/admin/login/verify", async (req, res) => {
  if (!admin2faEnabled) {
    return res.status(400).json({ error: "2FA is disabled" });
  }

  const schema = z.object({
    email: z.string().email(),
    code: z.string().min(6).max(6),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const { email, code } = parsed.data;
  if (email !== adminEmail) {
    return res.status(401).json({ error: "Invalid code" });
  }

  const otp = await AdminOtp.findOne({
    email,
    used_at: { $exists: false },
    expires_at: { $gt: new Date() },
  })
    .sort({ created_at: -1 })
    .lean();

  if (!otp) {
    return res.status(401).json({ error: "Invalid code" });
  }

  const ok = await bcrypt.compare(code, otp.code_hash);
  if (!ok) {
    return res.status(401).json({ error: "Invalid code" });
  }

  await AdminOtp.updateOne({ _id: otp._id }, { $set: { used_at: new Date() } });

  const token = jwt.sign({ email, role: "admin" }, process.env.JWT_SECRET, { expiresIn: "12h" });
  return res.json({ token });
});

const bookingSchema = z.object({
  customer_name: z.string().min(1),
  customer_email: z.string().email(),
  customer_phone: z.string().min(7).optional(),
  service: z.string().min(1),
  selected_services: z
    .array(
      z.object({
        name: z.string().min(1),
        category: z.string().optional(),
        category_values: z.array(z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)])).optional(),
        technician: z.string().optional(),
        price: z.number().optional(),
        duration_minutes: z.number().int().positive().optional(),
      })
    )
    .optional(),
  duration_minutes: z.number().int().positive().optional(),
  start_time: z.string().min(10),
  notes: z.string().max(1000).optional(),
});

app.post("/api/bookings", async (req, res) => {
  const parsed = bookingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const booking = parsed.data;

  // Normalize selected services durations to ensure consistent integer minutes
  if (Array.isArray(booking.selected_services) && booking.selected_services.length > 0) {
    booking.selected_services = booking.selected_services.map((svc) => {
      const duration = Number(svc?.duration_minutes ?? svc?.durationMinutes ?? 0);
      const normalized = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
      return { ...svc, duration_minutes: normalized };
    });
  }

  try {
    const startTime = new Date(booking.start_time);
    if (Number.isNaN(startTime.getTime())) {
      return res.status(400).json({ error: "Invalid start time" });
    }

    const requestedTechnicians = getRequestedTechnicians(booking.selected_services);
    const requestedDurationMinutes = Number(booking.duration_minutes || defaultAppointmentMinutes);
    const endTime = new Date(startTime.getTime() + requestedDurationMinutes * 60 * 1000);
    const requestedSegments = buildBookingSegments(
      { ...booking, start_time: startTime },
      defaultAppointmentMinutes
    );

    const overlaps = await Appointment.aggregate([
      {
        $addFields: {
          effective_end_time: {
            $ifNull: [
              "$end_time",
              {
                $dateAdd: {
                  startDate: "$start_time",
                  unit: "minute",
                  amount: { $ifNull: ["$duration_minutes", defaultAppointmentMinutes] },
                },
              },
            ],
          },
        },
      },
      {
        $match: {
          status: { $ne: "cancelled" },
          start_time: { $lt: endTime },
          effective_end_time: { $gt: startTime },
        },
      },
      {
        $project: {
          _id: 1,
          start_time: 1,
          end_time: "$effective_end_time",
          selected_services: 1,
        },
      },
    ]);

    const existingSegments = overlaps.flatMap((item) => buildBookingSegments(item, defaultAppointmentMinutes));

    if (requestedSegments.length > 0) {
      for (const segment of requestedSegments) {
        const requestedStart = new Date(segment.start_time);
        const requestedEnd = new Date(segment.end_time);
        const tech = String(segment.technician || "any").toLowerCase();

        // Count all overlapping segments (both specific techs and 'any') to check pool capacity
        const overlappingCount = existingSegments.filter((existing) => {
          const existingStart = new Date(existing.start_time);
          const existingEnd = new Date(existing.end_time);
          return existingStart < requestedEnd && existingEnd > requestedStart;
        }).length;
        if (overlappingCount >= technicianPoolSize) {
          return res.status(409).json({ error: "Time slot overlaps with another appointment" });
        }

        // If this segment targets a specific tech, ensure that technician isn't already assigned
        if (tech !== "any") {
          const hasSameTechConflict = existingSegments.some((existing) => {
            const existingTech = String(existing.technician || "any").toLowerCase();
            if (existingTech !== tech) {
              return false;
            }
            const existingStart = new Date(existing.start_time);
            const existingEnd = new Date(existing.end_time);
            return existingStart < requestedEnd && existingEnd > requestedStart;
          });
          if (hasSameTechConflict) {
            return res.status(409).json({ error: "Time slot overlaps with another appointment" });
          }
        }
      }
    } else if (requestedTechnicians.length > 0) {
      const hasSpecificConflict = overlaps.some((item) =>
        overlapsSpecificTechnician(item.selected_services, requestedTechnicians)
      );
      if (hasSpecificConflict) {
        return res.status(409).json({ error: "Time slot overlaps with another appointment" });
      }
    } else {
      const atCapacityRanges = buildAtCapacityRanges(overlaps, startTime, endTime, technicianPoolSize);
      if (atCapacityRanges.length > 0) {
        return res.status(409).json({ error: "Time slot overlaps with another appointment" });
      }
    }

    const created = await Appointment.create({
      ...booking,
      start_time: startTime,
      end_time: endTime,
      duration_minutes: requestedDurationMinutes,
    });

    const cancelUrl = buildBookingCancelUrl(created._id);
    await sendBookingEmails({ booking: created.toObject(), adminEmail });
    await sendBookingSmsNotification({
      booking: created.toObject(),
      body: `Nail Times: Hi ${created.customer_name}, we received your booking request for ${formatBookingDateTime(
        created.start_time
      )}. Services: ${toServiceSummary(created)}. We'll text you once it is confirmed.${cancelUrl ? ` Need to cancel? ${cancelUrl}` : ""}`,
    });
    await sendAdminBookingSmsNotification({ booking: created.toObject() });

    return res.status(201).json({
      ...created.toObject(),
      cancel_url: cancelUrl || undefined,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: "Time slot unavailable" });
    }
    return res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/bookings/availability", async (req, res) => {
  const date = req.query.date;
  const dayStartUtcInput = String(req.query.day_start_utc || "").trim();
  const dayEndUtcInput = String(req.query.day_end_utc || "").trim();
  const details = String(req.query.details || "").trim() === "1";
  const requestedTechnicians = String(req.query.technicians || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "Invalid date. Use YYYY-MM-DD" });
  }

  try {
    let dayStart = new Date(`${date}T00:00:00`);
    let dayEnd = new Date(`${date}T23:59:59.999`);

    if (dayStartUtcInput && dayEndUtcInput) {
      const parsedStart = new Date(dayStartUtcInput);
      const parsedEnd = new Date(dayEndUtcInput);
      if (!Number.isNaN(parsedStart.getTime()) && !Number.isNaN(parsedEnd.getTime()) && parsedEnd > parsedStart) {
        dayStart = parsedStart;
        dayEnd = parsedEnd;
      }
    }

    if (Number.isNaN(dayStart.getTime()) || Number.isNaN(dayEnd.getTime())) {
      return res.status(400).json({ error: "Invalid date. Use YYYY-MM-DD" });
    }

    const appointments = await Appointment.find({
      status: { $ne: "cancelled" },
      start_time: { $lt: dayEnd },
      end_time: { $gt: dayStart },
    })
      .sort({ start_time: 1 })
      .lean();

    if (details) {
      const segments = [];
      appointments.forEach((booking) => {
        const bookingSegments = buildBookingSegments(booking, defaultAppointmentMinutes);
        bookingSegments.forEach((segment) => {
          if (segment.end_time <= dayStart || segment.start_time >= dayEnd) {
            return;
          }
          segments.push({
            start_time: segment.start_time,
            end_time: segment.end_time,
            technician: segment.technician || "any",
          });
        });
      });
      return res.json({ date, segments, technician_pool_size: technicianPoolSize });
    }

    if (requestedTechnicians.length > 0) {
      const filtered = [];
      appointments.forEach((item) => {
        // skip appointments that don't involve any of the requested technicians
        if (!overlapsSpecificTechnician(item.selected_services, requestedTechnicians)) {
          return;
        }

        // build precise segments for this appointment (respects offsets and per-service technicians)
        const bookingSegments = buildBookingSegments(item, defaultAppointmentMinutes);
        bookingSegments.forEach((seg) => {
          const segTech = String(seg.technician || "any").toLowerCase();
          requestedTechnicians.forEach((tech) => {
            const target = String(tech).toLowerCase();
            if (segTech === "any" || segTech === target) {
              filtered.push({
                start_time: seg.start_time,
                end_time: seg.end_time,
                duration_minutes: Math.max(1, Math.round((new Date(seg.end_time).getTime() - new Date(seg.start_time).getTime()) / 60000)),
                status: item.status,
              });
            }
          });
        });
      });
      return res.json({ date, appointments: filtered });
    }

    const atCapacityRanges = buildAtCapacityRanges(appointments, dayStart, dayEnd, technicianPoolSize).map((range) => ({
      start_time: range.start_time,
      end_time: range.end_time,
      duration_minutes: Math.max(1, Math.round((range.end_time.getTime() - range.start_time.getTime()) / 60000)),
      status: "full",
    }));

    return res.json({ date, appointments: atCapacityRanges });
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/admin/bookings", requireAdmin, async (req, res) => {
  try {
    const bookings = await Appointment.find({})
      .sort({ start_time: -1 })
      .lean();
    return res.json(bookings);
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

function giftCardCode(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "");
}

function generateGiftCardReceiptNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `R-${date}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function generateGiftCardTransactionReceiptNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return `T-${date}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function amountToCents(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  return Math.round(amount * 100);
}

const giftCardFieldsSchema = z.object({
  code: z.string().trim().min(4).max(40),
  customer_name: z.string().trim().max(120).optional(),
  customer_email: z.string().trim().email().max(200).or(z.literal("")).optional(),
  customer_phone: z.string().trim().max(40).optional(),
  notes: z.string().trim().max(1000).optional(),
  status: z.enum(["active", "inactive", "expired"]).optional(),
});

app.get("/api/admin/gift-cards", requireAdmin, async (req, res) => {
  try {
    await expireGiftCards();
    const cards = await GiftCard.find({}).sort({ updated_at: -1 }).lean();
    return res.json(cards);
  } catch (error) {
    return res.status(500).json({ error: "Failed to load gift cards" });
  }
});

app.get("/api/gift-cards/lookup", requireGiftCardAccess, async (req, res) => {
  const code = giftCardCode(req.query.code);
  if (code.length < 4) {
    return res.status(400).json({ error: "Scan or enter a valid gift card" });
  }

  try {
    await expireGiftCards();
    const card = await GiftCard.findOne({ code }).lean();
    if (!card) {
      return res.status(404).json({ error: "Gift card not found" });
    }
    return res.json(card);
  } catch (error) {
    return res.status(500).json({ error: "Failed to look up gift card" });
  }
});

app.patch("/api/gift-cards/:id/contact", requireGiftCardAccess, async (req, res) => {
  const parsed = z.object({
    customer_name: z.string().trim().min(1).max(120).optional(),
    customer_email: z.string().trim().email().max(200).optional(),
    customer_phone: z.string().trim().min(1).max(40).optional(),
  }).strict().safeParse(req.body);

  if (!/^[a-fA-F0-9]{24}$/.test(req.params.id)) {
    return res.status(400).json({ error: "Invalid gift card ID" });
  }
  if (!parsed.success || Object.keys(parsed.data).length === 0) {
    return res.status(400).json({ error: "Enter a valid name, email, or phone number" });
  }

  try {
    const card = await GiftCard.findOneAndUpdate(
      {
        _id: req.params.id,
        $and: Object.keys(parsed.data).map((field) => ({
          $or: [{ [field]: null }, { [field]: /^\s*$/ }],
        })),
      },
      { $set: parsed.data },
      { new: true, runValidators: true }
    );
    if (!card) {
      const exists = await GiftCard.exists({ _id: req.params.id });
      return res.status(exists ? 409 : 404).json({
        error: exists
          ? "These details have already been saved. Scan the card again to see the latest details; only an admin can change them."
          : "Gift card not found",
      });
    }
    return res.json(card);
  } catch (error) {
    return res.status(500).json({ error: "Failed to save customer details" });
  }
});

app.post(["/api/admin/gift-cards", "/api/gift-cards"], requireGiftCardAccess, async (req, res) => {
  const parsed = giftCardFieldsSchema.safeParse(req.body || {});
  const initialBalanceValue = req.body?.initial_balance;
  const initialBalanceAmount = initialBalanceValue === "" || initialBalanceValue === undefined
    ? 0
    : Number(initialBalanceValue);
  const initialBalanceCents = Number.isFinite(initialBalanceAmount) && initialBalanceAmount >= 0
    ? Math.round(initialBalanceAmount * 100)
    : null;

  if (!parsed.success || initialBalanceCents === null) {
    return res.status(400).json({ error: "Enter valid gift card details and balance" });
  }

  try {
    const code = giftCardCode(parsed.data.code);
    if (code.length < 4) {
      return res.status(400).json({ error: "Gift card code must be at least 4 characters" });
    }

    const transactions = initialBalanceCents > 0
      ? [{
          type: "credit",
          amount_cents: initialBalanceCents,
          balance_after_cents: initialBalanceCents,
          note: "Initial balance",
          created_by: req.admin?.email || "Gift Card Worker",
        }]
      : [];

    const card = await GiftCard.create({
      ...parsed.data,
      code,
      receipt_number: generateGiftCardReceiptNumber(),
      issued_amount_cents: initialBalanceCents,
      status: parsed.data.status === "inactive" ? "inactive" : "active",
      expires_at: oneYearAfter(new Date()),
      balance_cents: initialBalanceCents,
      transactions,
    });
    return res.status(201).json(card);
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ error: "That gift card code already exists" });
    }
    return res.status(500).json({ error: "Failed to create gift card" });
  }
});

app.patch("/api/admin/gift-cards/:id", requireAdmin, async (req, res) => {
  const parsed = giftCardFieldsSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Enter valid gift card details" });
  }

  try {
    const existingCard = await GiftCard.findById(req.params.id);
    if (!existingCard) {
      return res.status(404).json({ error: "Gift card not found" });
    }

    const expirationDate = existingCard.expires_at || oneYearAfter(existingCard.created_at);
    const isExpired = expirationDate <= new Date();
    if (parsed.data.status === "expired" && !isExpired) {
      return res.status(400).json({ error: "Gift cards become expired automatically" });
    }

    const updates = {
      ...parsed.data,
      code: giftCardCode(parsed.data.code),
      status: isExpired ? "expired" : parsed.data.status,
      expires_at: expirationDate,
    };
    if (updates.code.length < 4) {
      return res.status(400).json({ error: "Gift card code must be at least 4 characters" });
    }
    const card = await GiftCard.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    if (!card) {
      return res.status(404).json({ error: "Gift card not found" });
    }
    return res.json(card);
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ error: "That gift card code already exists" });
    }
    return res.status(500).json({ error: "Failed to update gift card" });
  }
});

app.post(
  ["/api/admin/gift-cards/:id/transactions", "/api/gift-cards/:id/transactions"],
  requireGiftCardAccess,
  async (req, res) => {
  const type = req.body?.type;
  const amountCents = amountToCents(req.body?.amount);
  const note = String(req.body?.note || "").trim();

  if (!["credit", "debit"].includes(type) || !amountCents || note.length > 500) {
    return res.status(400).json({ error: "Enter a valid transaction type and amount" });
  }

  try {
    const card = await GiftCard.findById(req.params.id);
    if (!card) {
      return res.status(404).json({ error: "Gift card not found" });
    }
    const expirationDate = card.expires_at || oneYearAfter(card.created_at);
    if (!card.expires_at) {
      card.expires_at = expirationDate;
    }
    if (expirationDate <= new Date()) {
      if (card.status !== "expired") {
        card.status = "expired";
        await card.save();
      }
      return res.status(409).json({ error: "Expired gift cards cannot be used" });
    }
    if (card.status !== "active") {
      return res.status(409).json({ error: "Inactive gift cards cannot be used" });
    }

    const nextBalance = type === "credit"
      ? card.balance_cents + amountCents
      : card.balance_cents - amountCents;
    if (nextBalance < 0) {
      return res.status(409).json({ error: "Transaction exceeds the available balance" });
    }

    card.balance_cents = nextBalance;
    card.transactions.push({
      receipt_number: generateGiftCardTransactionReceiptNumber(),
      type,
      amount_cents: amountCents,
      balance_after_cents: nextBalance,
      note: note || (type === "credit" ? "Balance added" : "Gift card redeemed"),
      created_by: req.admin?.email || "Gift Card Worker",
    });
    await card.save();
    const responseCard = card.toObject();
    responseCard.transaction_receipt = responseCard.transactions[responseCard.transactions.length - 1];
    return res.status(201).json(responseCard);
  } catch (error) {
    return res.status(500).json({ error: "Failed to record transaction" });
  }
  }
);

app.post(
  ["/api/admin/gift-cards/:id/receipt", "/api/gift-cards/:id/receipt"],
  requireGiftCardAccess,
  async (req, res) => {
  const parsed = z.object({
    channel: z.enum(["email", "text", "printer"]),
    transaction_id: z.string().optional(),
  }).safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Choose email, text, or printer delivery" });
  }

  try {
    const card = await GiftCard.findById(req.params.id);
    if (!card) {
      return res.status(404).json({ error: "Gift card not found" });
    }

    const transaction = parsed.data.transaction_id
      ? card.transactions.id(parsed.data.transaction_id)
      : null;
    if (parsed.data.transaction_id && !transaction) {
      return res.status(404).json({ error: "Gift card transaction not found" });
    }
    const balanceBeforeCents = transaction
      ? transaction.type === "debit"
        ? transaction.balance_after_cents + transaction.amount_cents
        : transaction.balance_after_cents - transaction.amount_cents
      : undefined;
    const receiptNumber = transaction?.receipt_number || card.receipt_number;

    if (parsed.data.channel === "printer") {
      if (!printBridgeToken) {
        return res.status(503).json({ error: "Salon printer bridge is not configured" });
      }
      const job = await PrintJob.create({
        type: "gift_card_receipt",
        payload: {
          receipt_kind: transaction ? "transaction" : "issuance",
          receipt_number: receiptNumber,
          customer_name: card.customer_name,
          code: card.code,
          issued_amount_cents: card.issued_amount_cents,
          created_at: card.created_at,
          expires_at: card.expires_at,
          transaction_type: transaction?.type,
          transaction_amount_cents: transaction?.amount_cents,
          balance_before_cents: balanceBeforeCents,
          balance_after_cents: transaction?.balance_after_cents,
          transaction_note: transaction?.note,
          transaction_created_at: transaction?.created_at,
        },
        requested_by: req.admin?.email || "Gift Card Worker",
      });
      return res.status(202).json({
        ok: true,
        print_job_id: job._id,
        message: "Receipt queued for the salon printer",
      });
    }

    if (parsed.data.channel === "email") {
      if (!card.customer_email) {
        return res.status(400).json({ error: "Add a customer email before sending this receipt" });
      }
      const result = await sendGiftCardReceiptEmail({ card, transaction });
      if (result.skipped) {
        return res.status(503).json({ error: result.reason });
      }
      return res.json({ ok: true, message: `Receipt emailed to ${card.customer_email}` });
    }

    if (!card.customer_phone) {
      return res.status(400).json({ error: "Add a customer phone number before texting this receipt" });
    }
    const message = transaction
      ? [
          "nailtimesdallas.com Gift Card Transaction Receipt",
          `Receipt: ${receiptNumber}`,
          `Gift card: ${card.code}`,
          `Transaction: ${transaction.type === "debit" ? "Redeemed" : "Added"}`,
          `Amount: $${(Number(transaction.amount_cents || 0) / 100).toFixed(2)}`,
          `Previous balance: $${(Number(balanceBeforeCents || 0) / 100).toFixed(2)}`,
          `New balance: $${(Number(transaction.balance_after_cents || 0) / 100).toFixed(2)}`,
          `Date: ${formatBookingDateTime(transaction.created_at)}`,
          transaction.note ? `Note: ${transaction.note}` : "",
        ].filter(Boolean).join("\n")
      : [
          "nailtimesdallas.com Gift Card Receipt",
          `Receipt: ${card.receipt_number}`,
          `Gift card: ${card.code}`,
          `Amount: $${(Number(card.issued_amount_cents || 0) / 100).toFixed(2)}`,
          `Issued: ${formatBookingDateTime(card.created_at)}`,
          `Expires: ${formatBookingDateTime(card.expires_at)}`,
          "Present this code when redeeming.",
        ].join("\n");
    await sendSmsWithTwilio({ to: card.customer_phone, body: message });
    return res.json({ ok: true, message: `Receipt texted to ${card.customer_phone}` });
  } catch (error) {
    console.error("Failed to deliver gift card receipt", error.message || error);
    return res.status(500).json({ error: error.message || "Failed to deliver gift card receipt" });
  }
  }
);

app.get("/api/print-bridge/jobs/next", requirePrintBridge, async (req, res) => {
  try {
    const now = new Date();
    const leaseToken = crypto.randomBytes(24).toString("hex");
    const job = await PrintJob.findOneAndUpdate(
      {
        type: "gift_card_receipt",
        attempts: { $lt: 5 },
        $or: [
          { status: "queued" },
          { status: "printing", lease_until: { $lte: now } },
        ],
      },
      {
        $set: {
          status: "printing",
          lease_token: leaseToken,
          lease_until: new Date(now.getTime() + 60 * 1000),
          error: "",
        },
        $inc: { attempts: 1 },
      },
      { new: true, sort: { created_at: 1 } }
    ).lean();

    if (!job) {
      return res.status(204).send();
    }
    return res.json({
      id: job._id,
      type: job.type,
      payload: job.payload,
      lease_token: leaseToken,
    });
  } catch (error) {
    console.error("Failed to lease print job", error.message || error);
    return res.status(500).json({ error: "Failed to retrieve print job" });
  }
});

app.post("/api/print-bridge/jobs/:id/complete", requirePrintBridge, async (req, res) => {
  const parsed = z.object({
    lease_token: z.string().min(1),
    success: z.boolean(),
    error: z.string().trim().max(1000).optional(),
  }).safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid print completion payload" });
  }

  try {
    const updates = parsed.data.success
      ? { status: "printed", printed_at: new Date(), error: "", lease_token: null, lease_until: null }
      : { status: "failed", error: parsed.data.error || "Printer rejected the job", lease_token: null, lease_until: null };
    const job = await PrintJob.findOneAndUpdate(
      { _id: req.params.id, status: "printing", lease_token: parsed.data.lease_token },
      { $set: updates },
      { new: true }
    ).lean();
    if (!job) {
      return res.status(409).json({ error: "Print job lease is no longer valid" });
    }
    return res.json({ ok: true, status: job.status });
  } catch (error) {
    return res.status(500).json({ error: "Failed to complete print job" });
  }
});

app.delete("/api/admin/gift-cards/:id", requireAdmin, async (req, res) => {
  try {
    const card = await GiftCard.findByIdAndDelete(req.params.id);
    if (!card) {
      return res.status(404).json({ error: "Gift card not found" });
    }
    return res.json({ ok: true });
  } catch (error) {
    return res.status(500).json({ error: "Failed to delete gift card" });
  }
});

app.get("/api/admin/messages/groups", requireAdmin, async (req, res) => {
  try {
    const groups = await Message.aggregate([
      { $sort: { created_at: -1 } },
      {
        $group: {
          _id: "$customer_phone",
          customer_name: { $first: "$customer_name" },
          latest_message_at: { $max: "$created_at" },
          last_message_body: { $first: "$body" },
          last_direction: { $first: "$direction" },
          unread_count: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$direction", "inbound"] },
                    {
                      $or: [{ $eq: ["$read_at", null] }, { $not: ["$read_at"] }],
                    },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
      { $sort: { latest_message_at: -1 } },
    ]);

    const response = await Promise.all(
      groups.map(async (item) => ({
        customer_phone: item._id,
        customer_name: item.customer_name || (await getBookingCustomerName(item._id)),
        latest_message_at: item.latest_message_at,
        last_message_body: item.last_message_body,
        last_direction: item.last_direction,
        unread_count: item.unread_count,
      }))
    );

    const contacts = await AdminContact.find({}).lean();
    const existingPhones = new Set(response.map((item) => item.customer_phone));
    contacts.forEach((contact) => {
      if (!contact.customer_phone || existingPhones.has(contact.customer_phone)) {
        return;
      }
      response.push({
        customer_phone: contact.customer_phone,
        customer_name: contact.customer_name || "",
        latest_message_at: contact.updated_at || contact.created_at || new Date(0),
        last_message_body: "",
        last_direction: "outbound",
        unread_count: 0,
      });
    });

    response.sort((a, b) => new Date(b.latest_message_at).getTime() - new Date(a.latest_message_at).getTime());

    return res.json(response);
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/admin/messages/media/:id/:index", requireAdmin, async (req, res) => {
  try {
    const { id, index } = req.params;
    const itemIndex = Number(index);
    if (!Number.isInteger(itemIndex) || itemIndex < 0) {
      return res.status(400).json({ error: "Invalid media index" });
    }

    const message = await Message.findById(id).lean();
    if (!message) {
      return res.status(404).json({ error: "Message not found" });
    }

    const media = Array.isArray(message.media) ? message.media[itemIndex] : null;
    if (!media?.url) {
      return res.status(404).json({ error: "Media not found" });
    }

    requireTwilioCredentials();
    const auth = Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString("base64");
    const mediaResponse = await fetch(media.url, {
      headers: {
        Authorization: `Basic ${auth}`,
      },
    });

    if (!mediaResponse.ok) {
      return res.status(502).json({ error: "Failed to fetch media" });
    }

    const contentType = mediaResponse.headers.get("content-type") || media.content_type || "application/octet-stream";
    const bytes = Buffer.from(await mediaResponse.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    return res.status(200).send(bytes);
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.post("/api/admin/messages/contacts", requireAdmin, async (req, res) => {
  const schema = z.object({
    customer_phone: z.string().trim().min(7),
    customer_name: z.string().trim().max(120).optional().nullable(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const phone = normalizePhoneNumber(parsed.data.customer_phone);
  if (!phone) {
    return res.status(400).json({ error: "Invalid phone number" });
  }

  const name = String(parsed.data.customer_name || "").trim();

  try {
    const contact = await AdminContact.findOneAndUpdate(
      { customer_phone: phone },
      { $set: { customer_name: name || undefined } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    return res.status(201).json({
      ok: true,
      contact: {
        customer_phone: contact.customer_phone,
        customer_name: contact.customer_name || "",
      },
    });
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/admin/messages/:phone", requireAdmin, async (req, res) => {
  const phone = normalizePhoneNumber(req.params.phone);
  if (!phone) {
    return res.status(400).json({ error: "Invalid phone number" });
  }

  try {
    // Treat loading a conversation as active chat presence.
    setAdminActiveChat(phone);

    const messages = await Message.find({ customer_phone: phone })
      .sort({ created_at: 1 })
      .lean();
    const customerName = await getThreadName(phone);

    await Message.updateMany(
      {
        customer_phone: phone,
        direction: "inbound",
        read_at: { $exists: false },
      },
      { $set: { read_at: new Date() } }
    );

    return res.json({ customer_phone: phone, customer_name: customerName, messages });
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.patch("/api/admin/messages/:phone/name", requireAdmin, async (req, res) => {
  const schema = z.object({
    customer_name: z.string().trim().max(120).optional().nullable(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const phone = normalizePhoneNumber(req.params.phone);
  if (!phone) {
    return res.status(400).json({ error: "Invalid phone number" });
  }

  const nextName = String(parsed.data.customer_name || "").trim();

  try {
    const update = nextName ? { $set: { customer_name: nextName } } : { $unset: { customer_name: "" } };
    await Message.updateMany({ customer_phone: phone }, update);
    await AdminContact.updateOne(
      { customer_phone: phone },
      nextName ? { $set: { customer_name: nextName } } : { $unset: { customer_name: "" } },
      { upsert: true }
    );

    return res.json({ ok: true, customer_phone: phone, customer_name: nextName });
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.post("/api/admin/messages/:phone/reply", requireAdmin, async (req, res) => {
  const schema = z.object({
    body: z.string().trim().min(1).max(1600),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const phone = normalizePhoneNumber(req.params.phone);
  if (!phone) {
    return res.status(400).json({ error: "Invalid phone number" });
  }

  try {
    // Replying also means admin is actively in this chat.
    setAdminActiveChat(phone);

    const customerName = await getThreadName(phone);
    const twilioMessage = await sendSmsWithTwilio({
      to: phone,
      body: parsed.data.body,
    });

    const saved = await Message.create({
      customer_phone: phone,
      customer_name: customerName || undefined,
      direction: "outbound",
      body: parsed.data.body,
      twilio_message_sid: twilioMessage.sid || undefined,
      twilio_status: twilioMessage.status || undefined,
      read_at: new Date(),
    });

    return res.status(201).json({ ok: true, message: saved });
  } catch (error) {
    return res.status(502).json({ error: error.message || "Failed to send message" });
  }
});

app.post("/api/admin/bookings/:id/confirm", requireAdmin, async (req, res) => {
  try {
    const booking = await Appointment.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    if (booking.status === "confirmed") {
      return res.json({ ok: true, booking });
    }
    if (booking.status === "cancelled") {
      return res.status(409).json({ error: "Cancelled booking cannot be confirmed" });
    }

    booking.status = "confirmed";
    booking.confirmed_at = new Date();
    await booking.save();

    const cancelUrl = buildBookingCancelUrl(booking._id);
    await sendBookingConfirmedEmail({ booking: booking.toObject(), cancelUrl });
    await sendBookingSmsNotification({
      booking: booking.toObject(),
      body: `Nail Times: Hi ${booking.customer_name}, your appointment is confirmed for ${formatBookingDateTime(
        booking.start_time
      )}. See you soon!${cancelUrl ? ` Need to cancel? ${cancelUrl}` : ""}`,
    });

    return res.json({ ok: true, booking });
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.post("/api/bookings/cancel/:token", async (req, res) => {
  try {
    const bookingId = verifyBookingCancelToken(req.params.token);
    const booking = await Appointment.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    if (booking.status === "cancelled") {
      return res.json({ ok: true, already_cancelled: true, booking });
    }

    booking.status = "cancelled";
    booking.cancelled_at = new Date();
    await booking.save();

    return res.json({ ok: true, booking });
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res.status(400).json({ error: "Cancellation link has expired" });
    }
    if (error.name === "JsonWebTokenError" || error.message === "Invalid cancel token") {
      return res.status(400).json({ error: "Invalid cancellation link" });
    }
    return res.status(500).json({ error: "Server error" });
  }
});

app.get("/api/bookings/cancel/:token", async (req, res) => {
  try {
    const bookingId = verifyBookingCancelToken(req.params.token);
    const booking = await Appointment.findById(bookingId).lean();
    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    return res.json({
      ok: true,
      booking,
      can_cancel: booking.status !== "cancelled",
      already_cancelled: booking.status === "cancelled",
    });
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res.status(400).json({ error: "Cancellation link has expired" });
    }
    if (error.name === "JsonWebTokenError" || error.message === "Invalid cancel token") {
      return res.status(400).json({ error: "Invalid cancellation link" });
    }
    return res.status(500).json({ error: "Server error" });
  }
});

app.delete("/api/admin/bookings/:id", requireAdmin, async (req, res) => {
  const cancelSchema = z.object({
    reason: z.string().trim().max(1000).optional().nullable(),
  });

  const parsed = cancelSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const cancelReason = String(parsed.data.reason || "").trim();

  try {
    const booking = await Appointment.findById(req.params.id);
    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    if (booking.status === "cancelled") {
      return res.json({ ok: true, booking });
    }

    booking.status = "cancelled";
    booking.cancelled_at = new Date();
    booking.cancellation_reason = cancelReason || undefined;
    await booking.save();

    const reasonText = cancelReason ? ` Reason: ${cancelReason}` : "";
    await sendBookingSmsNotification({
      booking: booking.toObject(),
      body: `Nail Times: Hi ${booking.customer_name}, your appointment for ${formatBookingDateTime(
        booking.start_time
      )} has been cancelled.${reasonText} Please text us or rebook online if you need another time.`,
    });
    await sendBookingCancelledEmail({ booking: booking.toObject(), reason: cancelReason });

    return res.json({ ok: true, booking });
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.delete("/api/admin/bookings/:id/hard-delete", requireAdmin, async (req, res) => {
  try {
    const booking = await Appointment.findByIdAndDelete(req.params.id).lean();
    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    return res.json({ ok: true, deleted_id: booking._id });
  } catch (error) {
    return res.status(500).json({ error: "Server error" });
  }
});

app.post("/api/admin/messages/presence", requireAdmin, async (req, res) => {
  const schema = z.object({
    customer_phone: z.string().optional().nullable(),
    is_active: z.boolean().optional().default(true),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const phone = normalizePhoneNumber(parsed.data.customer_phone);
  if (!phone) {
    return res.json({ ok: true });
  }

  if (parsed.data.is_active) {
    setAdminActiveChat(phone);
  } else {
    clearAdminActiveChat(phone);
  }

  return res.json({ ok: true });
});
app.listen(port, () => {
  console.log(`Backend listening on ${port}`);
});
