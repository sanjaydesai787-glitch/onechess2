import fs from "fs";
import path from "path";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import {
  getMsg91Mode,
  isMsg91OtpConfigured,
  isMsg91WelcomeConfigured,
  sendMsg91Otp,
  sendMsg91WelcomeSms,
} from "./msg91Service.js";

const PENDING_PATH = path.join(process.cwd(), "pending-verifications.json");
const OTP_EXPIRY_MS = (Number(process.env.OTP_EXPIRY_MINUTES) || 10) * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;

function loadPending() {
  try {
    if (!fs.existsSync(PENDING_PATH)) return [];
    const raw = fs.readFileSync(PENDING_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function savePending(records) {
  fs.writeFileSync(PENDING_PATH, JSON.stringify(records, null, 2));
}

function purgeExpired(records) {
  const now = Date.now();
  return records.filter((entry) => new Date(entry.expiresAt).getTime() > now);
}

export function normalizePhone(phone) {
  const raw = String(phone || "").trim();
  if (!raw) return null;

  if (raw.startsWith("+")) {
    const digits = raw.slice(1).replace(/\D/g, "");
    if (digits.length >= 10 && digits.length <= 15) {
      return `+${digits}`;
    }
    return null;
  }

  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) {
    return `+91${digits}`;
  }
  if (digits.length === 12 && digits.startsWith("91")) {
    return `+${digits}`;
  }
  if (digits.length >= 11 && digits.length <= 15) {
    return `+${digits}`;
  }
  return null;
}

export function maskPhone(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return "";
  const digits = normalized.replace(/\D/g, "");
  if (digits.length <= 4) return normalized;
  return `${normalized.slice(0, -4).replace(/\d/g, "•")}${digits.slice(-4)}`;
}

export function validateEmail(email) {
  const trimmed = String(email || "").trim();
  if (!trimmed) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function generateOtp() {
  return crypto.randomInt(100000, 999999).toString();
}

function isTwilioConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID
      && process.env.TWILIO_AUTH_TOKEN
      && process.env.TWILIO_FROM_NUMBER,
  );
}

function isResendConfigured() {
  return Boolean(process.env.RESEND_API_KEY);
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getAppUrl() {
  return process.env.ONECHESS_APP_URL || process.env.APP_URL || "http://localhost:5173";
}

function buildOtpSmsBody(otp, expiryMinutes) {
  return `ONECHESS: Your verification code is ${otp}. Valid ${expiryMinutes} min. Do not share. -Team ONECHESS`;
}

function buildWelcomeSmsBody(fullName, username) {
  const name = String(fullName || "").trim();
  if (name) {
    return `Welcome to ONECHESS, ${name}! Account @${username} is live. Play, earn coins & climb the board. — ONECHESS`;
  }
  return `Welcome to ONECHESS! Account @${username} is live. Play, earn coins & climb the board. — ONECHESS`;
}

function buildWelcomeEmail(fullName, username) {
  const name = escapeHtml(String(fullName || "").trim() || "there");
  const safeUsername = escapeHtml(username);
  const appUrl = escapeHtml(getAppUrl());
  const supportEmail = escapeHtml(process.env.SUPPORT_EMAIL || "support@onechess.com");
  const subject = `Welcome to ONECHESS — @${username} is ready`;
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#2f2a24;max-width:520px;margin:0 auto">
      <p style="margin:0 0 16px;font-size:16px">Hi ${name},</p>
      <p style="margin:0 0 16px">Your ONECHESS account is verified and ready.</p>
      <p style="margin:0 0 8px"><strong>Username:</strong> @${safeUsername}</p>
      <p style="margin:0 0 20px"><strong>Mobile:</strong> verified ✓</p>
      <p style="margin:0 0 10px;font-weight:700">What you can do now:</p>
      <ul style="margin:0 0 24px;padding-left:20px">
        <li style="margin-bottom:6px">Play online chess &amp; quick matches</li>
        <li style="margin-bottom:6px">Earn coins from every game</li>
        <li style="margin-bottom:6px">Solve puzzles &amp; join tournaments</li>
        <li style="margin-bottom:6px">Customize your board in the Coin Shop</li>
      </ul>
      <p style="margin:0 0 24px">
        <a href="${appUrl}" style="display:inline-block;padding:12px 24px;border-radius:999px;background:#52b86a;color:#fffcf7;text-decoration:none;font-weight:700">
          Play Now
        </a>
      </p>
      <p style="margin:0 0 24px;color:#6f6558;font-size:14px">
        Need help? Reply to this email or contact
        <a href="mailto:${supportEmail}" style="color:#3d8f52">${supportEmail}</a>
      </p>
      <p style="margin:0;color:#8b7d6b;font-size:14px">
        Happy playing,<br/>
        The ONECHESS Team
      </p>
    </div>
  `;
  return { subject, html };
}

async function sendSmsRaw(phone, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;

  if (!isTwilioConfigured()) {
    console.log(`[verification:dev] SMS to ${phone}: ${body}`);
    return { mode: "dev", sent: true };
  }

  const auth = Buffer.from(`${sid}:${token}`).toString("base64");
  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: phone, From: from, Body: body }),
  });

  if (!resp.ok) {
    const details = await resp.text();
    console.error("[verification] Twilio SMS failed:", details);
    throw new Error("sms_failed");
  }

  return { mode: "twilio", sent: true };
}

async function sendOtpViaProvider(phone, otp, expiryMinutes) {
  if (isMsg91OtpConfigured()) {
    try {
      return await sendMsg91Otp(phone, otp, expiryMinutes);
    } catch (error) {
      console.error("[verification] MSG91 OTP failed, trying fallback:", error.message);
      if (!isTwilioConfigured()) {
        throw error;
      }
    }
  }

  const body = buildOtpSmsBody(otp, expiryMinutes);
  return sendSmsRaw(phone, body);
}

async function sendWelcomeViaProvider(phone, fullName, username) {
  if (isMsg91WelcomeConfigured()) {
    try {
      return await sendMsg91WelcomeSms(phone, fullName, username);
    } catch (error) {
      console.error("[verification] MSG91 welcome SMS failed, trying fallback:", error.message);
      if (!isTwilioConfigured()) {
        throw error;
      }
    }
  }

  const body = buildWelcomeSmsBody(fullName, username);
  return sendSmsRaw(phone, body);
}

async function sendEmail(to, subject, html) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.WELCOME_EMAIL_FROM || "ONECHESS <onboarding@onechess.com>";

  if (!isResendConfigured()) {
    console.log(`[verification:dev] Email to ${to}: ${subject}`);
    return { mode: "dev", sent: true };
  }

  const resp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from, to: [to], subject, html }),
  });

  if (!resp.ok) {
    const details = await resp.text();
    console.error("[verification] Resend email failed:", details);
    throw new Error("email_failed");
  }

  return { mode: "resend", sent: true };
}

export function findPendingById(id) {
  const records = purgeExpired(loadPending());
  savePending(records);
  return records.find((entry) => entry.id === id) || null;
}

export function findPendingByPhone(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  const records = purgeExpired(loadPending());
  savePending(records);
  return records.find((entry) => entry.phone === normalized) || null;
}

export function createPendingVerification(payload) {
  const phone = normalizePhone(payload.phone);
  if (!phone) {
    return { ok: false, error: "invalid_phone" };
  }
  if (!validateEmail(payload.email)) {
    return { ok: false, error: "invalid_email" };
  }

  const existing = findPendingByPhone(phone);
  if (existing && Date.now() - new Date(existing.lastSentAt).getTime() < RESEND_COOLDOWN_MS) {
    return {
      ok: false,
      error: "otp_cooldown",
      retryAfterSeconds: Math.ceil(
        (RESEND_COOLDOWN_MS - (Date.now() - new Date(existing.lastSentAt).getTime())) / 1000,
      ),
    };
  }

  const otp = generateOtp();
  const otpHash = bcrypt.hashSync(otp, 8);
  const now = new Date().toISOString();

  const record = {
    id: crypto.randomUUID(),
    phone,
    email: String(payload.email).trim().toLowerCase(),
    fullName: String(payload.fullName || "").trim(),
    username: String(payload.username || "").trim(),
    passwordHash: bcrypt.hashSync(String(payload.password), 10),
    agreeToTerms: Boolean(payload.agreeToTerms),
    termsVersion: String(payload.termsVersion || "1.0"),
    otpHash,
    attempts: 0,
    createdAt: now,
    lastSentAt: now,
    expiresAt: new Date(Date.now() + OTP_EXPIRY_MS).toISOString(),
  };

  let records = purgeExpired(loadPending());
  records = records.filter(
    (entry) => entry.phone !== phone && entry.username !== record.username,
  );
  records.push(record);
  savePending(records);

  return { ok: true, record, otp };
}

export async function sendOtpSms(phone, otp) {
  const expiryMinutes = Number(process.env.OTP_EXPIRY_MINUTES) || 10;
  return sendOtpViaProvider(phone, otp, expiryMinutes);
}

export function verifyPendingOtp(pendingId, otp) {
  let records = purgeExpired(loadPending());
  const index = records.findIndex((entry) => entry.id === pendingId);
  if (index === -1) {
    return { ok: false, error: "otp_expired" };
  }

  const record = records[index];
  if (record.attempts >= MAX_OTP_ATTEMPTS) {
    return { ok: false, error: "otp_max_attempts" };
  }

  record.attempts += 1;
  records[index] = record;
  savePending(records);

  if (!bcrypt.compareSync(String(otp), record.otpHash)) {
    return { ok: false, error: "otp_invalid", attemptsLeft: MAX_OTP_ATTEMPTS - record.attempts };
  }

  records = records.filter((entry) => entry.id !== pendingId);
  savePending(records);

  return { ok: true, record };
}

export async function sendWelcomeMessages({ phone, email, fullName, username }) {
  const { subject: emailSubject, html: emailHtml } = buildWelcomeEmail(fullName, username);

  const results = { sms: null, email: null, errors: [] };

  try {
    results.sms = await sendWelcomeViaProvider(phone, fullName, username);
  } catch (error) {
    results.errors.push("sms");
    console.error("[verification] Welcome SMS failed:", error);
  }

  try {
    results.email = await sendEmail(email, emailSubject, emailHtml);
  } catch (error) {
    results.errors.push("email");
    console.error("[verification] Welcome email failed:", error);
  }

  return results;
}

export function getVerificationMode() {
  const msg91 = getMsg91Mode();
  let sms = "dev";
  if (msg91 === "full") sms = "msg91";
  else if (msg91 === "otp-only" || msg91 === "welcome-only" || msg91 === "partial") sms = `msg91-${msg91}`;
  else if (isTwilioConfigured()) sms = "twilio";

  return {
    sms,
    msg91,
    email: isResendConfigured() ? "resend" : "dev",
  };
}
