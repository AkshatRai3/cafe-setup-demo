import { createPublicKey, verify as verifySignature } from "node:crypto";

let firebaseJwksCache = null;
let firebaseJwksExpiresAt = 0;

function normalizeIndianPhone(phone) {
  if (typeof phone !== "string") return null;
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("0091") && digits.length === 14) digits = digits.slice(4);
  else if (digits.startsWith("91") && digits.length === 12) digits = digits.slice(2);
  else if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `91${digits}` : null;
}

function textParameter(value) {
  return { type: "text", text: String(value ?? "") };
}

async function getFirebaseJwks() {
  if (firebaseJwksCache && Date.now() < firebaseJwksExpiresAt) return firebaseJwksCache;
  const response = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  if (!response.ok) throw new Error("Could not verify Firebase sign-in.");
  firebaseJwksCache = await response.json();
  const maxAge = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1]) || 300;
  firebaseJwksExpiresAt = Date.now() + maxAge * 1000;
  return firebaseJwksCache;
}

async function isAuthorizedDashboardRequest(req) {
  const authorization = req.headers?.authorization || req.headers?.Authorization || "";
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return false;

  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  if (header.alg !== "RS256" || typeof header.kid !== "string") return false;

  const projectId = process.env.FIREBASE_PROJECT_ID || "cafe-qr-pos-demo";
  const jwks = await getFirebaseJwks();
  const jwk = jwks.keys?.find(key => key.kid === header.kid);
  if (!jwk) return false;
  const signatureValid = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(parts[2], "base64url")
  );
  const now = Math.floor(Date.now() / 1000);
  const allowedEmail = (process.env.WHATSAPP_ALLOWED_EMAIL || "akshatrai313@gmail.com").toLowerCase();
  return signatureValid
    && claims.aud === projectId
    && claims.iss === `https://securetoken.google.com/${projectId}`
    && typeof claims.sub === "string" && claims.sub.length > 0
    && Number(claims.exp) > now
    && String(claims.email || "").toLowerCase() === allowedEmail;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed." });
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ ok: false, error: "Request body must be valid JSON." });
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ ok: false, error: "A JSON request body is required." });
  }

  const phone = normalizeIndianPhone(body.phone);
  if (!phone) {
    return res.status(400).json({ ok: false, error: "Enter a valid 10-digit Indian mobile number." });
  }
  if (body.type !== "bill_and_review" && body.type !== "offer") {
    return res.status(400).json({ ok: false, error: "Unsupported WhatsApp message type." });
  }

  let parameters;
  let templateName;
  if (body.type === "bill_and_review") {
    const billTotal = Number(body.billTotal);
    const tableNumber = Number(body.tableNumber);
    if (!Number.isFinite(billTotal) || billTotal < 0 || !Number.isInteger(tableNumber) || tableNumber < 1) {
      return res.status(400).json({ ok: false, error: "A valid bill total and table number are required." });
    }
    parameters = [
      textParameter(body.customerName || "Guest"),
      textParameter(tableNumber),
      textParameter(billTotal),
      textParameter(body.reviewUrl)
    ];
    templateName = process.env.WHATSAPP_TEMPLATE_BILL || "bill_review_receipt";
  } else {
    if (typeof body.offerText !== "string" || !body.offerText.trim()) {
      return res.status(400).json({ ok: false, error: "Offer text is required." });
    }
    parameters = [
      textParameter(body.customerName || "Guest"),
      textParameter(body.offerText.trim())
    ];
    templateName = process.env.WHATSAPP_TEMPLATE_OFFER || "comeback_offer";
  }

  const token = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) {
    return res.status(200).json({
      ok: true,
      simulated: true,
      message: "WhatsApp API not configured yet (simulated send)."
    });
  }

  try {
    if (!await isAuthorizedDashboardRequest(req)) {
      return res.status(401).json({ ok: false, error: "Sign in with the authorized dashboard account." });
    }
  } catch (error) {
    console.error("Could not validate dashboard authorization.", error);
    return res.status(503).json({ ok: false, error: "Could not verify dashboard authorization." });
  }

  const apiVersion = process.env.WHATSAPP_API_VERSION || "v21.0";
  const endpoint = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "template",
        template: {
          name: templateName,
          language: { code: "en_US" },
          components: [{ type: "body", parameters }]
        }
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      return res.status(502).json({
        ok: false,
        error: result.error?.message || "WhatsApp API rejected the message."
      });
    }
    return res.status(200).json({ ok: true, simulated: false, message: "WhatsApp message sent." });
  } catch (error) {
    console.error("WhatsApp API request failed.", error);
    return res.status(502).json({ ok: false, error: "Could not reach the WhatsApp API." });
  }
}
