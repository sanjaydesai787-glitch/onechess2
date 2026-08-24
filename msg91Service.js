/**
 * MSG91 SMS (India DLT) — OTP API + Flow API for welcome messages.
 * Docs: https://msg91.com/help/dlt-registration-in-india/map-sms-content-template-on-msg91-api-panel
 */

export function isMsg91Configured() {
  return Boolean(process.env.MSG91_AUTH_KEY);
}

export function isMsg91OtpConfigured() {
  return Boolean(process.env.MSG91_AUTH_KEY && process.env.MSG91_OTP_TEMPLATE_ID);
}

export function isMsg91WelcomeConfigured() {
  return Boolean(process.env.MSG91_AUTH_KEY && process.env.MSG91_WELCOME_FLOW_ID);
}

/** E.164 +91… → 919876543210 (MSG91 format) */
export function toMsg91Mobile(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return null;
  return digits;
}

function getAuthKey() {
  return process.env.MSG91_AUTH_KEY || "";
}

async function parseMsg91Response(resp) {
  const raw = await resp.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }

  if (!resp.ok) {
    console.error("[msg91] HTTP error:", resp.status, raw);
    throw new Error("msg91_http_error");
  }

  if (data?.type && data.type !== "success") {
    console.error("[msg91] API error:", data);
    throw new Error(data.message || "msg91_failed");
  }

  return data;
}

/**
 * Send signup OTP via MSG91 OTP API (DLT template).
 * Register on DLT:
 * ONECHESS: Your verification code is {#var#}. Valid {#var#} min. Do not share. -Team ONECHESS
 */
export async function sendMsg91Otp(phone, otp, expiryMinutes) {
  const templateId = process.env.MSG91_OTP_TEMPLATE_ID;
  if (!templateId) {
    throw new Error("msg91_otp_template_missing");
  }

  const mobile = toMsg91Mobile(phone);
  if (!mobile) {
    throw new Error("invalid_phone");
  }

  const payload = {
    template_id: templateId,
    mobile,
    otp: String(otp),
    otp_length: String(otp).length,
    otp_expiry: String(expiryMinutes),
  };

  const resp = await fetch("https://control.msg91.com/api/v5/otp", {
    method: "POST",
    headers: {
      authkey: getAuthKey(),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });

  await parseMsg91Response(resp);
  return { mode: "msg91-otp", sent: true };
}

/**
 * Send welcome SMS via MSG91 Flow API (separate DLT template).
 * Register on DLT:
 * Welcome to ONECHESS, {#var#}! Account @{#var#} is live. Play, earn coins & climb the board. — ONECHESS
 *
 * Map Flow on MSG91 with variables (example): ##name##, ##username##
 */
export async function sendMsg91WelcomeSms(phone, fullName, username) {
  const flowId = process.env.MSG91_WELCOME_FLOW_ID;
  if (!flowId) {
    throw new Error("msg91_welcome_flow_missing");
  }

  const mobile = toMsg91Mobile(phone);
  if (!mobile) {
    throw new Error("invalid_phone");
  }

  const nameKey = process.env.MSG91_WELCOME_VAR_NAME || "name";
  const usernameKey = process.env.MSG91_WELCOME_VAR_USERNAME || "username";
  const name = String(fullName || "").trim() || "Player";

  const recipient = {
    mobiles: mobile,
    [nameKey]: name,
    [usernameKey]: username,
  };

  const resp = await fetch("https://control.msg91.com/api/v5/flow/", {
    method: "POST",
    headers: {
      authkey: getAuthKey(),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      template_id: flowId,
      short_url: "0",
      recipients: [recipient],
    }),
  });

  await parseMsg91Response(resp);
  return { mode: "msg91-flow", sent: true };
}

export function getMsg91Mode() {
  if (!isMsg91Configured()) return "off";
  if (isMsg91OtpConfigured() && isMsg91WelcomeConfigured()) return "full";
  if (isMsg91OtpConfigured()) return "otp-only";
  if (isMsg91WelcomeConfigured()) return "welcome-only";
  return "partial";
}

/** DLT template text for MSG91 / TRAI registration */
export const MSG91_DLT_TEMPLATES = {
  otp: "ONECHESS: Your verification code is {#var#}. Valid {#var#} min. Do not share. -Team ONECHESS",
  welcome: "Welcome to ONECHESS, {#var#}! Account @{#var#} is live. Play, earn coins & climb the board. — ONECHESS",
};
