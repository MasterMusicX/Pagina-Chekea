/**
 * ============================================================================
 * CKEKEA — SERVIDOR STANDALONE 100% INDEPENDIENTE (RAILWAY + NEON + WHATSAPP)
 * ============================================================================
 * Corre todo en un único servicio independiente sin depender de enlaces externos:
 *  - Web multipágina (index, login, dashboard, admin, chatbot, planes, api-studio, fundadores)
 *  - Auth seguro (Neon PostgreSQL + scrypt + JWT) + Superadmin (josemigueldav05@gmail.com)
 *  - Gestor de inventario por empresa (`products` + `stocks`)
 *  - Bot WhatsApp integrado (`server/whatsappBot.js` con QR, Pairing Code y Toggle ON/OFF)
 *  - API pública SaaS (`/api/v1/chatbot/*`, `/api/v1/stock/import`, `/api/v1/bot/*`)
 *  - Adaptador de API Bancaria (`server/bankApi.js`) + analíticas por empresa (`usage_metrics`)
 */

"use strict";

const path = require("path");
const crypto = require("crypto");
const dns = require("dns");
if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

// Proteger el proceso Node 20 contra rechazos asíncronos de Puppeteer/WhatsApp (evita 502 Bad Gateway)
process.on("unhandledRejection", (reason) => {
  console.error("[Guard] UnhandledRejection capturado (servidor sigue activo):", reason && reason.message ? reason.message : reason);
});
process.on("uncaughtException", (err) => {
  console.error("[Guard] UncaughtException capturado (servidor sigue activo):", err && err.message ? err.message : err);
});

const express = require("express");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const fetch = require("node-fetch");
const { Pool } = require("pg");
const { BANK_PROVIDERS, maskSecret, verifyBankPayment } = require("./bankApi");
const bncClient = require("./bncClient");
const bncPush = require("./bncPush");
const whatsappValidator = require("./whatsappValidator");
const whatsappBot = require("./whatsappBot");
const { generateResilientAiReply, getAiEngineStatus } = require("./aiEngine");
const mailer = require("./mailer");

const PORT = Number(process.env.PORT || 3000);
const DB_URL = (
  process.env.DATABASE_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL ||
  ""
).trim();
const JWT_SECRET = (process.env.JWT_SECRET || "premium_soft_jwt_secret_key_2026_secure").trim();
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "30d";
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || "").trim();
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free";
const OPENROUTER_API_URL = process.env.OPENROUTER_API_URL || "https://openrouter.ai/api/v1/chat/completions";

const COTIZAVE_API_KEY = (process.env.COTIZAVE_API_KEY || "").trim();
const COTIZAVE_API_URL = (process.env.COTIZAVE_API_URL || "https://api.cotizave.com/v2/fx/VE/rates/ve-bcv").trim();
const COTIZAVE_CACHE_TTL_MS = Math.max(60000, Number(process.env.COTIZAVE_CACHE_TTL_MS || 3600000));
const DEFAULT_BCV_FALLBACK = Number(process.env.DEFAULT_BCV_RATE || 922.56);

const bcvRateCache = {
  rate: DEFAULT_BCV_FALLBACK,
  effectiveDate: null,
  updatedAt: null,
  source: "BCV (referencial)",
  fetchedAt: 0
};
let bcvInFlightPromise = null;

async function getLiveBcvRate(forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && bcvRateCache.fetchedAt > 0 && now - bcvRateCache.fetchedAt < COTIZAVE_CACHE_TTL_MS) {
    return {
      rate: bcvRateCache.rate,
      effectiveDate: bcvRateCache.effectiveDate,
      updatedAt: bcvRateCache.updatedAt,
      source: bcvRateCache.source,
      cached: true
    };
  }

  if (!COTIZAVE_API_KEY) {
    return {
      rate: bcvRateCache.rate,
      effectiveDate: bcvRateCache.effectiveDate,
      updatedAt: bcvRateCache.updatedAt,
      source: "BCV (referencial)",
      cached: false
    };
  }

  if (bcvInFlightPromise) {
    return bcvInFlightPromise;
  }

  bcvInFlightPromise = (async () => {
    try {
      const res = await fetch(COTIZAVE_API_URL, {
        method: "GET",
        headers: {
          "X-API-Key": COTIZAVE_API_KEY,
          Accept: "application/json"
        },
        timeout: 12000
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = await res.json();
      const rawRate = Number(
        json.mid ||
          json.rate ||
          json.price ||
          (json.data && (json.data.mid || json.data.rate))
      );
      if (Number.isFinite(rawRate) && rawRate > 0) {
        bcvRateCache.rate = Number(rawRate.toFixed(4));
        bcvRateCache.effectiveDate = json.effective_date || null;
        bcvRateCache.updatedAt = json.updated_at || json.fetched_at || new Date().toISOString();
        bcvRateCache.source = "BCV Oficial · Cotizave";
        bcvRateCache.fetchedAt = Date.now();
        return {
          rate: bcvRateCache.rate,
          effectiveDate: bcvRateCache.effectiveDate,
          updatedAt: bcvRateCache.updatedAt,
          source: bcvRateCache.source,
          cached: false
        };
      }
      throw new Error("Formato de tasa inválido");
    } catch (err) {
      console.warn("[BCV] No se pudo actualizar desde Cotizave:", err.message);
      // Plan B automático: consultar tasa BCV oficial directo desde BNC si tiene credenciales
      const bncCreds = bncClient.resolveBncCredentials({});
      if (bncCreds.clientGUID && bncCreds.masterKey) {
        try {
          const bncRateRes = await bncClient.getExchangeRates(bncCreds);
          const bncUsd = Number(
            (bncRateRes.data && (bncRateRes.data.PriceRateUSD || bncRateRes.data.PriceRateBCV)) || 0
          );
          if (Number.isFinite(bncUsd) && bncUsd > 0) {
            bcvRateCache.rate = Number(bncUsd.toFixed(4));
            bcvRateCache.effectiveDate = (bncRateRes.data && (bncRateRes.data.ValueDate || bncRateRes.data.dtRate)) || null;
            bcvRateCache.updatedAt = new Date().toISOString();
            bcvRateCache.source = "BCV Oficial · BNC API";
            bcvRateCache.fetchedAt = Date.now();
            return {
              rate: bcvRateCache.rate,
              effectiveDate: bcvRateCache.effectiveDate,
              updatedAt: bcvRateCache.updatedAt,
              source: bcvRateCache.source,
              cached: false
            };
          }
        } catch (bncErr) {
          console.warn("[BCV] Plan B BNC tampoco disponible:", bncErr.message);
        }
      }
      return {
        rate: bcvRateCache.rate,
        effectiveDate: bcvRateCache.effectiveDate,
        updatedAt: bcvRateCache.updatedAt,
        source: bcvRateCache.fetchedAt > 0 ? bcvRateCache.source : "BCV (referencial)",
        cached: bcvRateCache.fetchedAt > 0
      };
    } finally {
      bcvInFlightPromise = null;
    }
  })();

  return bcvInFlightPromise;
}

const INITIAL_SUPERADMIN_EMAIL = (process.env.SUPERADMIN_EMAIL || "josemigueldav05@gmail.com").trim().toLowerCase();
const INITIAL_SUPERADMIN_PASS = process.env.SUPERADMIN_PASSWORD || "Zangetsu1531.";

const pool = DB_URL
  ? new Pool({
      connectionString: DB_URL,
      ssl: { rejectUnauthorized: false },
      max: Number(process.env.PG_POOL_MAX || 25),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000
    })
  : null;

// Caché de inventario en RAM por empresa (TTL 30s) para soportar 1.000+ clientes simultáneos sin saturar Neon
const INVENTORY_CACHE_TTL_MS = 30000;
const tenantInventoryCache = new Map();

function invalidateTenantInventoryCache(tenantId) {
  if (tenantId) tenantInventoryCache.delete(tenantId);
}

async function getCachedTenantInventory(tenantId) {
  const cached = tenantInventoryCache.get(tenantId);
  if (cached && Date.now() - cached.fetchedAt < INVENTORY_CACHE_TTL_MS) {
    return cached.rows;
  }
  const invRes = await pool.query(
    `SELECT p.id, p.sku, p.name, p.active_ingredient, p.presentation, p.laboratory, p.base_price,
            COALESCE(SUM(s.quantity), 0)::int AS quantity
     FROM products p
     LEFT JOIN stocks s ON s.product_id = p.id
     WHERE p.tenant_id = $1 AND p.is_active = true
     GROUP BY p.id
     ORDER BY quantity DESC, p.name ASC
     LIMIT 500`,
    [tenantId]
  );
  tenantInventoryCache.set(tenantId, { rows: invRes.rows, fetchedAt: Date.now() });
  return invRes.rows;
}

// Hub SSE en tiempo real para empujar alertas de Pago Móvil al Dashboard (dentro y fuera de la página)
const paymentSseClients = new Map(); // tenantId -> Set<res>

function addPaymentSseClient(tenantId, res) {
  if (!paymentSseClients.has(tenantId)) paymentSseClients.set(tenantId, new Set());
  paymentSseClients.get(tenantId).add(res);
}

function removePaymentSseClient(tenantId, res) {
  const set = paymentSseClients.get(tenantId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) paymentSseClients.delete(tenantId);
}

function broadcastPaymentEvent(tenantId, eventName, payload) {
  const set = paymentSseClients.get(tenantId);
  if (!set || !set.size) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  set.forEach((res) => {
    try {
      res.write(frame);
    } catch {
      removePaymentSseClient(tenantId, res);
    }
  });
}

function sanitizePendingPayment(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    orderCode: row.order_code,
    customerName: row.customer_name || "Cliente",
    customerPhone: row.customer_phone || "",
    productId: row.product_id || null,
    productName: row.product_name,
    sku: row.sku || "",
    quantity: Number(row.quantity || 1),
    amountUsd: Number(row.amount_usd || 0),
    amountBs: Number(row.amount_bs || 0),
    reference: row.reference,
    originBank: row.origin_bank || "Pago Móvil",
    receiptNote: row.receipt_note || "",
    status: row.status,
    stockDeducted: Boolean(row.stock_deducted),
    validatedBy: row.validated_by || null,
    validatedAt: row.validated_at || null,
    createdAt: row.created_at
  };
}

async function createPendingPaymentAlert(tenantId, opts) {
  const bcv = await getLiveBcvRate(false);
  const rate = Number((bcv && bcv.rate) || DEFAULT_BCV_FALLBACK);
  const qty = Math.max(1, parseInt(opts.quantity, 10) || 1);
  const amountUsd = Number(opts.amountUsd || 0);
  const amountBs = Number(opts.amountBs || (amountUsd * rate).toFixed(2));
  const id = uuidv4();
  const orderCode = opts.orderCode || `PED-${Math.floor(1000 + Math.random() * 9000)}`;

  const inserted = await pool.query(
    `INSERT INTO pending_payments
      (id, tenant_id, order_code, customer_name, customer_phone, product_id, product_name, sku,
       quantity, amount_usd, amount_bs, reference, origin_bank, receipt_note, status, stock_deducted, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'PENDING', false, NOW())
     RETURNING *`,
    [
      id,
      tenantId,
      orderCode,
      String(opts.customerName || "Cliente WhatsApp").trim(),
      String(opts.customerPhone || "").replace(/\D/g, ""),
      opts.productId || null,
      String(opts.productName || "Pedido WhatsApp").trim(),
      String(opts.sku || "").trim(),
      qty,
      amountUsd,
      amountBs,
      String(opts.reference || "").trim(),
      String(opts.originBank || "Pago Móvil").trim(),
      String(opts.receiptNote || "").trim()
    ]
  );

  const payment = sanitizePendingPayment(inserted.rows[0]);
  broadcastPaymentEvent(tenantId, "new_payment", payment);
  return payment;
}

function detectPaymentReportInMessage(rawText, allProducts) {
  const txt = String(rawText || "").trim();
  const refMatch = txt.match(/(?:ref(?:erencia)?|comprobante|pago\s*m[oó]vil|transferencia|pagu[eé]|envi[eé])\D{0,16}(\d{4,12})/i);
  if (!refMatch) return null;
  const reference = refMatch[1];

  const norm = txt
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  // Detectar producto del inventario mencionado en el mensaje
  let matched = null;
  for (let i = 0; i < allProducts.length; i++) {
    const p = allProducts[i];
    const pName = String(p.name || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const firstWord = pName.split(/\s+/)[0];
    if ((pName && norm.includes(pName)) || (firstWord && firstWord.length >= 4 && norm.includes(firstWord))) {
      matched = p;
      break;
    }
    if (p.sku && norm.includes(String(p.sku).toLowerCase())) {
      matched = p;
      break;
    }
  }
  if (!matched && allProducts.length > 0) {
    matched = allProducts[0];
  }

  const qtyMatch = txt.match(/\b(\d{1,3})\s*(?:x|unid|unidad|unidades|caja|cajas|frasco|frascos|paquete|paquetes|de\b)/i);
  const quantity = qtyMatch ? Math.max(1, parseInt(qtyMatch[1], 10)) : 1;

  return {
    reference,
    quantity,
    product: matched
  };
}

const TRIAL_DAYS = Number(process.env.TRIAL_DAYS || 7);
const ALLOWED_MESSAGE_LIMITS = [500, 1500, 15000];

function sanitizeMessageLimit(val, role) {
  if (String(role || "").toUpperCase() === "SUPERADMIN") return 0;
  const n = parseInt(val, 10);
  if (ALLOWED_MESSAGE_LIMITS.includes(n)) return n;
  if (Number.isFinite(n) && n >= 100 && n <= 100000) return n;
  return 500;
}

function computeAccountLockState(row) {
  if (!row || row.role === "SUPERADMIN") {
    return {
      isSuperadmin: true,
      trialExpired: false,
      trialDaysLeft: null,
      quotaExceeded: false,
      messagesUsed: Number((row && row.messages_used) || 0),
      messageLimit: 0,
      messagesRemaining: null,
      locked: false,
      lockReason: null
    };
  }

  const now = Date.now();
  const isTrial = String(row.payment_status || "TRIAL").toUpperCase() === "TRIAL";
  const trialEndsMs = row.trial_ends_at ? new Date(row.trial_ends_at).getTime() : null;
  const trialExpired = Boolean(isTrial && trialEndsMs && now > trialEndsMs);
  const trialDaysLeft =
    isTrial && trialEndsMs ? Math.max(0, Math.ceil((trialEndsMs - now) / (24 * 3600 * 1000))) : null;

  const limit = Math.max(1, Number(row.message_limit || 500));
  const used = Math.max(0, Number(row.messages_used || 0));
  const remaining = Math.max(0, limit - used);
  const quotaExceeded = used >= limit;

  return {
    isSuperadmin: false,
    trialExpired,
    trialDaysLeft,
    quotaExceeded,
    messagesUsed: used,
    messageLimit: limit,
    messagesRemaining: remaining,
    locked: trialExpired,
    lockReason: trialExpired ? "TRIAL_EXPIRED" : quotaExceeded ? "QUOTA_EXCEEDED" : null
  };
}

let dbReady = false;
let dbLastError = DB_URL ? null : "Falta configurar la variable DATABASE_URL en Railway → Variables.";

// ============================================================================
// UTILIDADES CRIPTOGRÁFICAS
// ============================================================================
function uuidv4() {
  const bytes = crypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function toBase64Url(str) {
  return Buffer.from(str, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").toString("utf8");
}

function generateTenantApiKey(tenantId, tenantSecret) {
  const encodedId = toBase64Url(tenantId);
  const masterSecret = `${JWT_SECRET}:${tenantSecret}`;
  const signature = crypto
    .createHmac("sha256", masterSecret)
    .update(tenantId)
    .digest("hex")
    .substring(0, 32);
  return `sk_live_${encodedId}_${signature}`;
}

async function verifyTenantApiKey(apiKey) {
  if (!pool || !apiKey || !apiKey.startsWith("sk_live_")) return null;
  const parts = apiKey.split("_");
  if (parts.length < 4) return null;
  const signature = parts.pop();
  const encodedId = parts.slice(2).join("_");

  let tenantId;
  try {
    tenantId = fromBase64Url(encodedId);
  } catch {
    return null;
  }

  const res = await pool.query(
    `SELECT t.id AS tenant_id, t.webhook_secret, wc.*
     FROM tenants t
     LEFT JOIN web_clients wc ON wc.tenant_id = t.id
     WHERE t.id = $1 LIMIT 1`,
    [tenantId]
  );
  if (!res.rows.length) return null;
  const row = res.rows[0];
  const expectedKey = generateTenantApiKey(row.tenant_id, row.webhook_secret);
  const expectedSig = expectedKey.split("_").pop();

  try {
    const a = Buffer.from(signature, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  } catch {
    return null;
  }
  return row;
}

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString("hex");
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`scrypt$${salt}$${derivedKey.toString("hex")}`);
    });
  });
}

function verifyPassword(password, storedHash) {
  return new Promise((resolve, reject) => {
    const parts = String(storedHash || "").split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt") return resolve(false);
    const salt = parts[1];
    const expectedHex = parts[2];
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      const a = Buffer.from(expectedHex, "hex");
      const b = Buffer.from(derivedKey.toString("hex"), "hex");
      if (a.length !== b.length) return resolve(false);
      resolve(crypto.timingSafeEqual(a, b));
    });
  });
}

function signClientJwt(client) {
  return jwt.sign(
    {
      sub: client.tenant_id,
      clientId: client.id,
      email: client.email,
      role: client.role || "USER",
      planTier: client.plan_tier
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
}

function sanitizeClient(row) {
  const lock = computeAccountLockState(row);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    fullName: row.full_name,
    businessName: row.business_name,
    businessType: row.business_type,
    email: row.email,
    phone: row.phone,
    role: row.role || "USER",
    isActive: row.is_active !== false,
    planTier: row.plan_tier,
    paymentStatus: row.payment_status,
    paymentReference: row.payment_reference,
    botEnabled: row.bot_enabled,
    botName: row.bot_name,
    whatsappPhone: row.whatsapp_phone,
    businessHours: row.business_hours,
    deliveryInfo: row.delivery_info,
    apiKey: row.api_key,
    messageLimit: lock.messageLimit,
    messagesUsed: lock.messagesUsed,
    messagesRemaining: lock.messagesRemaining,
    quotaExceeded: lock.quotaExceeded,
    trialEndsAt: row.trial_ends_at || null,
    trialDaysLeft: lock.trialDaysLeft,
    trialExpired: lock.trialExpired,
    locked: lock.locked,
    lockReason: lock.lockReason,
    createdAt: row.created_at
  };
}

function sanitizeBankConfig(row, tenantIdOverride) {
  const effectiveTenantId = (row && row.tenant_id) || tenantIdOverride || null;
  const pushEndpoints = bncPush.buildPushEndpointsSummary(process.env.APP_PUBLIC_URL, effectiveTenantId);
  if (!row) {
    return {
      provider: "BNC",
      verificationMode: "MANUAL",
      apiBaseUrl: bncClient.DEFAULT_BNC_BASE_URL,
      apiKeyMasked: "",
      hasApiKey: false,
      hasClientSecret: false,
      merchantId: "",
      accountNumber: process.env.BNC_ACCOUNT_NUMBER || "",
      accountPhone: process.env.PAYMENT_PHONE || "0424-6003606",
      accountRif: process.env.BNC_CLIENT_ID || process.env.PAYMENT_RIF || "V-31.091.406",
      autoApprove: true,
      ownerWhatsappPhones: process.env.OWNER_WHATSAPP_PHONES || "",
      whatsappAutoNotify: true,
      whatsappOnlyMode: false,
      pushApiKeyMasked: maskSecret(process.env.BNC_PUSH_API_KEY || ""),
      hasPushApiKey: Boolean(process.env.BNC_PUSH_API_KEY),
      pushEndpoints
    };
  }
  return {
    id: row.id,
    tenantId: row.tenant_id || null,
    scope: row.scope,
    provider: row.provider,
    verificationMode: row.verification_mode,
    apiBaseUrl: row.api_base_url || "",
    apiKeyMasked: maskSecret(row.api_key),
    hasApiKey: Boolean(row.api_key),
    hasClientSecret: Boolean(row.client_secret),
    merchantId: row.merchant_id || "",
    accountNumber: row.account_number || row.merchant_id || "",
    accountPhone: row.account_phone || "",
    accountRif: row.account_rif || "",
    autoApprove: row.auto_approve !== false,
    ownerWhatsappPhones: row.owner_whatsapp_phones || "",
    whatsappAutoNotify: row.whatsapp_auto_notify !== false,
    whatsappOnlyMode: Boolean(row.whatsapp_only_mode),
    pushApiKeyMasked: maskSecret(row.push_api_key || process.env.BNC_PUSH_API_KEY || ""),
    hasPushApiKey: Boolean(row.push_api_key || process.env.BNC_PUSH_API_KEY),
    pushEndpoints,
    updatedAt: row.updated_at
  };
}

// ============================================================================
// BASE DE DATOS: ESQUEMA, SEED SUPERADMIN Y CONSUMO
// ============================================================================
async function ensureMainBranch(clientDb, tenantId) {
  const existing = await clientDb.query(
    `SELECT id FROM branches WHERE tenant_id = $1 AND is_main = true LIMIT 1`,
    [tenantId]
  );
  if (existing.rows.length > 0) return existing.rows[0].id;

  const branchId = uuidv4();
  await clientDb.query(
    `INSERT INTO branches (id, name, code_premium_soft, is_main, tenant_id, created_at, updated_at)
     VALUES ($1, 'Almacén Principal', '01', true, $2, NOW(), NOW())`,
    [branchId, tenantId]
  );
  return branchId;
}

async function createAccountInDb(db, opts) {
  const normalizedEmail = String(opts.email).trim().toLowerCase();
  const safeRole = String(opts.role || "USER").toUpperCase() === "SUPERADMIN" ? "SUPERADMIN" : "USER";
  const safePlanTier =
    safeRole === "SUPERADMIN"
      ? "ADMIN"
      : ["ESTANDAR", "PRO", "GOLD"].includes(String(opts.planTier || "PRO").toUpperCase())
        ? String(opts.planTier || "PRO").toUpperCase()
        : "PRO";
  const prismaPlan = safePlanTier === "ESTANDAR" ? "LITE" : "PRO";
  const safeRubro = ["RETAIL", "PHARMACY", "TECH", "HARDWARE"].includes(String(opts.businessType || "RETAIL").toUpperCase())
    ? String(opts.businessType || "RETAIL").toUpperCase()
    : "RETAIL";
  const cleanPhone = String(opts.phone || "").replace(/\D/g, "") || null;

  const passwordHash = await hashPassword(String(opts.password));
  const webhookSecret = crypto.randomBytes(32).toString("hex");
  const signatureTag = `[${safeRubro}] — ${String(opts.businessName).trim()} Bot`;

  const existingTenant = await db.query(
    `SELECT id, webhook_secret FROM tenants WHERE email = $1 LIMIT 1`,
    [normalizedEmail]
  );

  let tenantId;
  let activeSecret;
  if (existingTenant.rows.length > 0) {
    tenantId = existingTenant.rows[0].id;
    activeSecret = existingTenant.rows[0].webhook_secret || webhookSecret;
    await db.query(
      `UPDATE tenants
       SET name = $1, plan = $2::"PlanType", bot_signature = $3,
           whatsapp_enabled = true, whatsapp_phone = COALESCE($4, whatsapp_phone), updated_at = NOW()
       WHERE id = $5`,
      [String(opts.businessName).trim(), prismaPlan, signatureTag, cleanPhone, tenantId]
    );
  } else {
    tenantId = uuidv4();
    activeSecret = webhookSecret;
    await db.query(
      `INSERT INTO tenants (id, name, email, plan, webhook_secret, whatsapp_enabled, whatsapp_phone, bot_signature, created_at, updated_at)
       VALUES ($1, $2, $3, $4::"PlanType", $5, true, $6, $7, NOW(), NOW())`,
      [tenantId, String(opts.businessName).trim(), normalizedEmail, prismaPlan, activeSecret, cleanPhone, signatureTag]
    );
  }

  await ensureMainBranch(db, tenantId);
  const apiKey = generateTenantApiKey(tenantId, activeSecret);
  const clientId = uuidv4();

  const safeMsgLimit = sanitizeMessageLimit(opts.messageLimit, safeRole);
  const paymentStatusFinal = safeRole === "SUPERADMIN" ? "ADMIN" : opts.paymentStatus || "TRIAL";
  const trialEndsAt =
    safeRole !== "SUPERADMIN" && paymentStatusFinal === "TRIAL"
      ? new Date(Date.now() + TRIAL_DAYS * 24 * 3600 * 1000).toISOString()
      : null;

  const inserted = await db.query(
    `INSERT INTO web_clients
      (id, tenant_id, full_name, business_name, business_type, email, phone, password_hash,
       role, is_active, plan_tier, payment_status, message_limit, messages_used, billing_cycle_start, trial_ends_at,
       bot_enabled, bot_name, whatsapp_phone, api_key, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10, $11, $12, 0, NOW(), $13, true, 'Max', $14, $15, NOW(), NOW())
     RETURNING *`,
    [
      clientId,
      tenantId,
      String(opts.fullName).trim(),
      String(opts.businessName).trim(),
      safeRubro,
      normalizedEmail,
      cleanPhone,
      passwordHash,
      safeRole,
      safePlanTier,
      paymentStatusFinal,
      safeMsgLimit,
      trialEndsAt,
      cleanPhone,
      apiKey
    ]
  );

  return inserted.rows[0];
}

async function ensureSchemaAndSeed() {
  if (!pool) {
    dbReady = false;
    dbLastError = "DATABASE_URL no está configurada en las Variables de Railway.";
    console.warn("[DB]", dbLastError);
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS web_clients (
      id                TEXT PRIMARY KEY,
      tenant_id         TEXT NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
      full_name         TEXT NOT NULL,
      business_name     TEXT NOT NULL,
      business_type     TEXT NOT NULL DEFAULT 'RETAIL',
      email             TEXT NOT NULL UNIQUE,
      phone             TEXT,
      password_hash     TEXT NOT NULL,
      role              TEXT NOT NULL DEFAULT 'USER',
      is_active         BOOLEAN NOT NULL DEFAULT TRUE,
      plan_tier         TEXT NOT NULL DEFAULT 'ESTANDAR',
      payment_status    TEXT NOT NULL DEFAULT 'TRIAL',
      payment_reference TEXT,
      bot_enabled       BOOLEAN NOT NULL DEFAULT TRUE,
      bot_name          TEXT NOT NULL DEFAULT 'Max',
      whatsapp_phone    TEXT,
      business_hours    TEXT DEFAULT 'Lunes a Sábado de 8:00am a 7:00pm',
      delivery_info     TEXT DEFAULT 'Sí, hacemos envíos y entregas en tienda.',
      api_key           TEXT NOT NULL,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'USER';
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS message_limit INTEGER NOT NULL DEFAULT 500;
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS messages_used INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS billing_cycle_start TIMESTAMPTZ NOT NULL DEFAULT NOW();
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ;
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS quota_alert_sent_at TIMESTAMPTZ;
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS trial_alert_sent_at TIMESTAMPTZ;
    ALTER TABLE web_clients ADD COLUMN IF NOT EXISTS last_weekly_report_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS usage_metrics (
      id           TEXT PRIMARY KEY,
      tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      metric_type  TEXT NOT NULL,
      endpoint     TEXT,
      tokens_used  INTEGER NOT NULL DEFAULT 0,
      latency_ms   INTEGER NOT NULL DEFAULT 0,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_usage_metrics_tenant_date ON usage_metrics(tenant_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS bank_integrations (
      id                TEXT PRIMARY KEY,
      tenant_id         TEXT UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
      scope             TEXT NOT NULL DEFAULT 'TENANT',
      provider          TEXT NOT NULL DEFAULT 'MERCANTIL',
      verification_mode TEXT NOT NULL DEFAULT 'MANUAL',
      api_base_url      TEXT,
      api_key           TEXT,
      client_secret     TEXT,
      merchant_id       TEXT,
      account_number    TEXT,
      account_phone     TEXT,
      account_rif       TEXT,
      auto_approve          BOOLEAN NOT NULL DEFAULT TRUE,
      owner_whatsapp_phones TEXT,
      push_api_key          TEXT,
      whatsapp_auto_notify  BOOLEAN NOT NULL DEFAULT TRUE,
      whatsapp_only_mode    BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE bank_integrations ADD COLUMN IF NOT EXISTS account_number TEXT;
    ALTER TABLE bank_integrations ADD COLUMN IF NOT EXISTS owner_whatsapp_phones TEXT;
    ALTER TABLE bank_integrations ADD COLUMN IF NOT EXISTS push_api_key TEXT;
    ALTER TABLE bank_integrations ADD COLUMN IF NOT EXISTS whatsapp_auto_notify BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE bank_integrations ADD COLUMN IF NOT EXISTS whatsapp_only_mode BOOLEAN NOT NULL DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS bnc_push_notifications (
      id                     TEXT PRIMARY KEY,
      dedup_key              TEXT UNIQUE NOT NULL,
      environment            TEXT NOT NULL DEFAULT 'PROD',
      tenant_id              TEXT REFERENCES tenants(id) ON DELETE SET NULL,
      payment_type           TEXT NOT NULL,
      origin_bank_reference  TEXT,
      destiny_bank_reference TEXT,
      origin_bank_code       TEXT,
      tx_date                TEXT,
      tx_hour                TEXT,
      currency_code          TEXT,
      amount                 NUMERIC(16,2) NOT NULL DEFAULT 0,
      commerce_id            TEXT,
      commerce_phone         TEXT,
      client_phone           TEXT,
      client_id              TEXT,
      concept                TEXT,
      debtor_account         TEXT,
      debtor_id              TEXT,
      creditor_account       TEXT,
      auth_method            TEXT,
      process_status         TEXT NOT NULL DEFAULT 'RECEIVED',
      matched_payment_id     TEXT,
      matched_note           TEXT,
      raw_payload            JSONB,
      received_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      processed_at           TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_bnc_push_env_tenant_date ON bnc_push_notifications(environment, tenant_id, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bnc_push_origin_ref ON bnc_push_notifications(origin_bank_reference);

    CREATE TABLE IF NOT EXISTS pending_payments (
      id             TEXT PRIMARY KEY,
      tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      order_code     TEXT NOT NULL,
      customer_name  TEXT,
      customer_phone TEXT,
      product_id     TEXT,
      product_name   TEXT NOT NULL,
      sku            TEXT,
      quantity       INTEGER NOT NULL DEFAULT 1,
      amount_usd     NUMERIC(12,2) NOT NULL DEFAULT 0,
      amount_bs      NUMERIC(14,2) NOT NULL DEFAULT 0,
      reference      TEXT NOT NULL,
      origin_bank    TEXT DEFAULT 'Pago Móvil',
      receipt_note   TEXT,
      status         TEXT NOT NULL DEFAULT 'PENDING',
      stock_deducted BOOLEAN NOT NULL DEFAULT FALSE,
      validated_by   TEXT,
      validated_at   TIMESTAMPTZ,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_pending_payments_tenant_status ON pending_payments(tenant_id, status, created_at DESC);
  `);

  const existingAdmin = await pool.query(
    `SELECT id, role FROM web_clients WHERE email = $1 LIMIT 1`,
    [INITIAL_SUPERADMIN_EMAIL]
  );

  if (!existingAdmin.rows.length) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await createAccountInDb(db, {
        fullName: "José Davalillo",
        businessName: "SINKR∞ HQ",
        businessType: "TECH",
        email: INITIAL_SUPERADMIN_EMAIL,
        phone: "584246003606",
        password: INITIAL_SUPERADMIN_PASS,
        role: "SUPERADMIN",
        planTier: "ADMIN",
        paymentStatus: "ADMIN"
      });
      await db.query("COMMIT");
      console.log(`[Seed] Superadmin listo en Neon: ${INITIAL_SUPERADMIN_EMAIL}`);
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      console.warn("[Seed]", err.message);
    } finally {
      db.release();
    }
  } else if (existingAdmin.rows[0].role !== "SUPERADMIN") {
    await pool.query(`UPDATE web_clients SET role = 'SUPERADMIN', plan_tier = 'ADMIN', payment_status = 'ADMIN', is_active = true WHERE id = $1`, [
      existingAdmin.rows[0].id
    ]);
  }

  // Migración limpia: renombrar registros antiguos de Ckekea -> SINKR∞ y quitar planes a Superadmins
  await pool
    .query(`
      UPDATE web_clients
      SET business_name = REGEXP_REPLACE(business_name, 'ckekea|chekea', 'SINKR∞', 'gi'), updated_at = NOW()
      WHERE business_name ~* 'ckekea|chekea';

      UPDATE tenants
      SET name = REGEXP_REPLACE(name, 'ckekea|chekea', 'SINKR∞', 'gi'),
          bot_signature = REGEXP_REPLACE(COALESCE(bot_signature, ''), 'ckekea|chekea', 'SINKR∞', 'gi'),
          updated_at = NOW()
      WHERE name ~* 'ckekea|chekea' OR COALESCE(bot_signature, '') ~* 'ckekea|chekea';

      UPDATE web_clients
      SET plan_tier = 'ADMIN', payment_status = 'ADMIN', message_limit = 0, trial_ends_at = NULL, updated_at = NOW()
      WHERE role = 'SUPERADMIN' AND (plan_tier <> 'ADMIN' OR payment_status <> 'ADMIN' OR message_limit <> 0);

      UPDATE web_clients
      SET trial_ends_at = created_at + INTERVAL '7 days', updated_at = NOW()
      WHERE role <> 'SUPERADMIN' AND payment_status = 'TRIAL' AND trial_ends_at IS NULL;
    `)
    .catch((err) => console.warn("[Migration SINKR∞]", err.message));

  dbReady = true;
  dbLastError = null;
  console.log("[DB] Neon PostgreSQL conectado correctamente.");
}

function recordUsage(tenantId, metricType, endpoint, tokensUsed, latencyMs) {
  if (!pool || !tenantId) return;
  pool
    .query(
      `INSERT INTO usage_metrics (id, tenant_id, metric_type, endpoint, tokens_used, latency_ms, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [uuidv4(), tenantId, metricType, endpoint || "", Number(tokensUsed || 0), Number(latencyMs || 0)]
    )
    .catch(() => {});
}

// ============================================================================
// MOTOR CONVERSACIONAL UNIFICADO (WEB + WHATSAPP + /api/v1/chatbot/message)
// ============================================================================
async function safeJsonFetch(url, options) {
  try {
    const res = await fetch(url, Object.assign({ timeout: 9000 }, options));
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data: json };
  } catch (err) {
    return { ok: false, status: 0, error: err.message };
  }
}

async function triggerTrialExpiredEmailOnce(clientRow) {
  if (!pool || !clientRow || clientRow.trial_alert_sent_at) return;
  try {
    const upd = await pool.query(
      `UPDATE web_clients SET trial_alert_sent_at = NOW() WHERE id = $1 AND trial_alert_sent_at IS NULL RETURNING *`,
      [clientRow.id]
    );
    if (!upd.rows.length) return;
    const mailRes = await mailer.sendTrialExpiredEmail(upd.rows[0]);
    await pool
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'TRIAL_EXPIRED_EMAIL', $3, $4::jsonb, NOW())`,
        [
          uuidv4(),
          clientRow.tenant_id,
          `Demo de 7 días vencida (${clientRow.email})`,
          JSON.stringify(mailRes)
        ]
      )
      .catch(() => {});
  } catch {
    // silencioso
  }
}

async function triggerQuotaExhaustedEmailOnce(clientRow) {
  if (!pool || !clientRow || clientRow.quota_alert_sent_at) return;
  try {
    const upd = await pool.query(
      `UPDATE web_clients SET quota_alert_sent_at = NOW() WHERE id = $1 AND quota_alert_sent_at IS NULL RETURNING *`,
      [clientRow.id]
    );
    if (!upd.rows.length) return;
    const mailRes = await mailer.sendQuotaExhaustedEmail(upd.rows[0]);
    await pool
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'QUOTA_EXCEEDED_EMAIL', $3, $4::jsonb, NOW())`,
        [
          uuidv4(),
          clientRow.tenant_id,
          `Límite de ${upd.rows[0].message_limit} mensajes agotado (${clientRow.email})`,
          JSON.stringify(mailRes)
        ]
      )
      .catch(() => {});
  } catch {
    // silencioso
  }
}

async function runWeeklyReportsBatch(forceAll) {
  if (!pool || !dbReady) return { processed: 0, sent: 0, results: [] };
  const query = forceAll
    ? `SELECT * FROM web_clients WHERE role <> 'SUPERADMIN' AND is_active = true`
    : `SELECT * FROM web_clients
       WHERE role <> 'SUPERADMIN'
         AND is_active = true
         AND (last_weekly_report_at IS NULL AND created_at <= NOW() - INTERVAL '7 days'
              OR last_weekly_report_at <= NOW() - INTERVAL '7 days')`;

  const res = await pool.query(query);
  const results = [];
  let sentCount = 0;

  for (let i = 0; i < res.rows.length; i++) {
    const client = res.rows[i];
    const mailRes = await mailer.sendWeeklyUsageReportEmail(client);
    await pool.query(`UPDATE web_clients SET last_weekly_report_at = NOW() WHERE id = $1`, [client.id]);
    await pool
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'WEEKLY_REPORT_EMAIL', $3, $4::jsonb, NOW())`,
        [
          uuidv4(),
          client.tenant_id,
          `Reporte semanal enviado a ${client.email} (restan ${Math.max(0, Number(client.message_limit || 500) - Number(client.messages_used || 0))} msgs)`,
          JSON.stringify(mailRes)
        ]
      )
      .catch(() => {});
    if (mailRes.sent) sentCount += 1;
    results.push({ email: client.email, businessName: client.business_name, sent: mailRes.sent, reason: mailRes.reason || "OK" });
  }
  return { processed: res.rows.length, sent: sentCount, results };
}

async function generateInventoryBotReply(clientRow, message, endpointLabel) {
  const started = Date.now();
  const tenantId = clientRow.tenant_id;

  // 1) Verificar bloqueo por vencimiento de demo 7 días
  const lock = computeAccountLockState(clientRow);
  if (lock.trialExpired) {
    triggerTrialExpiredEmailOnce(clientRow).catch(() => {});
    return {
      reply: "Tu demo gratuita de 7 días ha finalizado. Activa un plan en SINKR∞ para reactivar tu bot de inmediato.",
      source: "Demo 7 días vencida",
      blocked: true,
      code: "TRIAL_EXPIRED"
    };
  }

  if (clientRow.bot_enabled === false) {
    return {
      reply: "Tu bot está APAGADO actualmente. Actívalo desde el Dashboard para responder a los clientes.",
      source: "Bot Pausado"
    };
  }

  // 2) Control atómico de cuota mensual de mensajes (solo aplica a usuarios comunes)
  if (!lock.isSuperadmin) {
    const consumed = await pool.query(
      `UPDATE web_clients
       SET messages_used = messages_used + 1, updated_at = NOW()
       WHERE id = $1 AND messages_used < message_limit
       RETURNING *`,
      [clientRow.id]
    );
    if (!consumed.rows.length) {
      triggerQuotaExhaustedEmailOnce(clientRow).catch(() => {});
      return {
        reply: `Has alcanzado el límite de ${lock.messageLimit} mensajes de tu plan. Enviamos una alerta a tu correo (${clientRow.email}); amplía tu paquete de mensajes para continuar.`,
        source: "Límite de mensajes alcanzado",
        blocked: true,
        code: "QUOTA_EXCEEDED"
      };
    }
    const updatedRow = consumed.rows[0];
    if (Number(updatedRow.messages_used) >= Number(updatedRow.message_limit)) {
      triggerQuotaExhaustedEmailOnce(updatedRow).catch(() => {});
    }
  } else {
    pool.query(`UPDATE web_clients SET messages_used = messages_used + 1 WHERE id = $1`, [clientRow.id]).catch(() => {});
  }

  // 3) Leer inventario desde caché RAM (30s) para soportar 1.000+ usuarios simultáneos sin saturar Neon
  const allProducts = await getCachedTenantInventory(tenantId);

  // 3.5) Si el cliente reporta una referencia de Pago Móvil:
  //      - Si hay API Bancaria activa (ej. BNC BANK_API), intenta validación automática en tiempo real + descuento oficial de stock.
  //      - Si está en modo MANUAL o el banco aún no confirma el movimiento, dispara alerta en vivo al Dashboard.
  const detectedPayment = detectPaymentReportInMessage(message, allProducts);
  if (detectedPayment && detectedPayment.reference) {
    const phoneMatch = String(message).match(/\((\d{10,15})\)/);
    const nameMatch = String(message).match(/^([^(:]{2,40})\s*\(\d{10,15}\):/);
    const prod = detectedPayment.product;
    const unitPrice = prod ? Number(prod.base_price || 0) : 0;
    const totalUsd = Number((unitPrice * detectedPayment.quantity).toFixed(2));
    const bcv = await getLiveBcvRate(false);
    const rate = Number((bcv && bcv.rate) || DEFAULT_BCV_FALLBACK);
    const totalBs = Number((totalUsd * rate).toFixed(2));

    const bankCfg = await resolveEffectiveBankConfig(tenantId).catch(() => null);
    const bankMode = String((bankCfg && bankCfg.verification_mode) || "MANUAL").toUpperCase();
    const payerPhoneClean = phoneMatch ? phoneMatch[1] : "";

    // Paso 1: Verificación instantánea contra BNC NotificationPush V2.0 (si el banco ya empujó el pago)
    const pushHit = await bncPush
      .findUnusedBncPushMatch(pool, tenantId, detectedPayment.reference, totalBs, payerPhoneClean)
      .catch(() => null);

    if (pushHit && (!bankCfg || bankCfg.auto_approve !== false)) {
      const autoAlert = await createPendingPaymentAlert(tenantId, {
        customerName: nameMatch ? nameMatch[1].trim() : "Cliente",
        customerPhone: payerPhoneClean,
        productId: prod ? prod.id : null,
        productName: prod ? prod.name : "Pedido verificado",
        sku: prod ? prod.sku : "",
        quantity: detectedPayment.quantity,
        amountUsd: totalUsd,
        amountBs: Number(pushHit.amount || totalBs),
        reference: detectedPayment.reference,
        originBank: `BNC Push (${pushHit.origin_bank_code || "0191"})`,
        receiptNote: `Conciliado vía BNC NotificationPush V2.0 (${pushHit.payment_type})`
      });
      const approved = await approvePendingPaymentAtomic(tenantId, autoAlert.id, "AUTO:BNC_PUSH_V2");
      await pool
        .query(
          `UPDATE bnc_push_notifications
           SET process_status = 'MATCHED_AUTO', matched_payment_id = $1, matched_note = $2, processed_at = NOW()
           WHERE id = $3`,
          [autoAlert.id, `Pedido ${autoAlert.orderCode}`, pushHit.id]
        )
        .catch(() => {});

      whatsappValidator
        .notifyBusinessOwnersViaWhatsApp(
          pool,
          whatsappBot,
          tenantId,
          [
            `*PAGO AUTO-VERIFICADO (BNC Push V2.0)*`,
            `Pedido: *${autoAlert.orderCode}* · Ref *#${detectedPayment.reference}*`,
            `Monto: *Bs ${Number(pushHit.amount || totalBs).toFixed(2)}*`,
            `Producto: ${detectedPayment.quantity}x ${autoAlert.productName}`,
            `Stock oficial: ${approved.stockDeducted ? `Descontado (restan ${approved.remainingStock})` : "Actualizado"}`
          ].join("\n")
        )
        .catch(() => {});

      recordUsage(tenantId, "BANK_VERIFY", "bot_bnc_push_auto", 0, Date.now() - started);
      recordUsage(tenantId, "CHATBOT_MSG", endpointLabel || "/api/bot/chat", 0, Date.now() - started);
      return {
        reply: `¡Pago confirmado al instante vía *BNC NotificationPush*! Ref *#${detectedPayment.reference}* (Bs ${Number(pushHit.amount || totalBs).toFixed(2)} · Pedido *${autoAlert.orderCode}* · ${detectedPayment.quantity}x ${autoAlert.productName}). Tu pedido ha sido liberado.`,
        source: "Validación Instantánea BNC Push V2.0",
        pendingPayment: approved.payment || autoAlert
      };
    }

    if (bankCfg && (bankMode === "BANK_API" || bankMode === "SIMULATED") && bankCfg.auto_approve !== false) {
      const bankCheck = await verifyBankPayment(bankCfg, {
        reference: detectedPayment.reference,
        amountUsd: totalUsd,
        amountBs: totalBs,
        payerPhone: payerPhoneClean
      });
      recordUsage(tenantId, "BANK_VERIFY", "bot_auto_verify", 0, Date.now() - started);

      if (bankCheck.verified) {
        const autoAlert = await createPendingPaymentAlert(tenantId, {
          customerName: nameMatch ? nameMatch[1].trim() : "Cliente",
          customerPhone: payerPhoneClean,
          productId: prod ? prod.id : null,
          productName: prod ? prod.name : "Pedido verificado",
          sku: prod ? prod.sku : "",
          quantity: detectedPayment.quantity,
          amountUsd: totalUsd,
          amountBs: totalBs,
          reference: detectedPayment.reference,
          originBank: bankCheck.provider || "BNC",
          receiptNote: bankCheck.message
        });

        const approved = await approvePendingPaymentAtomic(tenantId, autoAlert.id, `AUTO:${bankCheck.provider}`);
        whatsappValidator
          .notifyBusinessOwnersViaWhatsApp(
            pool,
            whatsappBot,
            tenantId,
            [
              `*PAGO AUTO-VERIFICADO (${bankCheck.provider})*`,
              `Pedido: *${autoAlert.orderCode}* · Ref *#${detectedPayment.reference}*`,
              `Monto: *Bs ${Number(totalBs).toFixed(2)}* ($${Number(totalUsd).toFixed(2)})`,
              `Producto: ${detectedPayment.quantity}x ${autoAlert.productName}`,
              `Stock oficial: ${approved.stockDeducted ? `Descontado (restan ${approved.remainingStock})` : "Actualizado"}`
            ].join("\n")
          )
          .catch(() => {});

        recordUsage(tenantId, "CHATBOT_MSG", endpointLabel || "/api/bot/chat", 0, Date.now() - started);
        return {
          reply: `¡Pago verificado automáticamente con *${bankCheck.provider}*! Ref *#${detectedPayment.reference}* (Pedido *${autoAlert.orderCode}* · ${detectedPayment.quantity}x ${autoAlert.productName}). Tu pedido ha sido confirmado y liberado.`,
          source: `Validación Automática ${bankCheck.provider}`,
          bankVerification: bankCheck
        };
      }
    }

    const createdAlert = await createPendingPaymentAlert(tenantId, {
      customerName: nameMatch ? nameMatch[1].trim() : "Cliente",
      customerPhone: payerPhoneClean,
      productId: prod ? prod.id : null,
      productName: prod ? prod.name : "Pedido por confirmar",
      sku: prod ? prod.sku : "",
      quantity: detectedPayment.quantity,
      amountUsd: totalUsd,
      amountBs: totalBs,
      reference: detectedPayment.reference,
      originBank: "Pago Móvil",
      receiptNote: String(message).slice(0, 220)
    });

    // Notificar al dueño/cajeros por WhatsApp para que puedan validar SIN entrar a la web ni al dashboard
    whatsappValidator
      .notifyBusinessOwnersViaWhatsApp(
        pool,
        whatsappBot,
        tenantId,
        [
          `*NUEVO PAGO POR VALIDAR (${clientRow.business_name || "SINKR∞"})*`,
          `Pedido: *${createdAlert.orderCode}* · Ref: *#${createdAlert.reference}*`,
          `Cliente: ${createdAlert.customerName}${createdAlert.customerPhone ? ` (${createdAlert.customerPhone})` : ""}`,
          `Producto: ${createdAlert.quantity}x ${createdAlert.productName}`,
          `Monto: *Bs ${Number(createdAlert.amountBs).toFixed(2)}* ($${Number(createdAlert.amountUsd).toFixed(2)})`,
          ``,
          `Responde directo aquí (sin abrir la web):`,
          `• *aprobar ${createdAlert.orderCode}*`,
          `• *rechazar ${createdAlert.orderCode}*`,
          `• *validar ${createdAlert.reference} ${Number(createdAlert.amountBs).toFixed(2)}*`
        ].join("\n")
      )
      .catch(() => {});

    recordUsage(tenantId, "CHATBOT_MSG", endpointLabel || "/api/bot/chat", 0, Date.now() - started);
    return {
      reply: `¡Gracias! Recibimos tu referencia *#${createdAlert.reference}* (Pedido *${createdAlert.orderCode}* · ${createdAlert.quantity}x ${createdAlert.productName}). Enviamos una alerta inmediata a caja para validar tu pago y liberar tu stock en instantes.`,
      source: "Alerta Pago Móvil -> WhatsApp + Dashboard",
      pendingPayment: createdAlert
    };
  }

  // 4) Motor IA resiliente (Plan A: OpenRouter <-> Plan B: Google Gemini <-> Plan C: Catálogo instantáneo)
  const aiOut = await generateResilientAiReply(clientRow, allProducts, message);
  recordUsage(tenantId, "CHATBOT_MSG", endpointLabel || "/api/bot/chat", aiOut.tokensUsed || 0, Date.now() - started);

  return {
    reply: aiOut.reply,
    source: aiOut.source
  };
}

// Conectar mensajes entrantes del WhatsApp Bot embebido a Neon + Validador Sin Dashboard + IA
whatsappBot.setMessageHandler(async ({ phone, customerName, text }) => {
  if (!pool || !dbReady || !text) return null;

  // 1) Comandos directos de caja/validación para dueños autorizados (funciona SIN abrir la web ni el dashboard)
  const ownerReply = await whatsappValidator.tryHandleOwnerWhatsAppCommand(
    {
      pool,
      whatsappBot,
      getLiveBcvRate,
      approvePendingPaymentAtomic,
      rejectPendingPaymentAtomic,
      recordUsage
    },
    { phone, text }
  );
  if (ownerReply) return ownerReply;

  // 2) Flujo normal de atención a clientes
  const res = await pool.query(
    `SELECT * FROM web_clients
     WHERE is_active = true
     ORDER BY (CASE WHEN email = $1 THEN 0 ELSE 1 END), updated_at DESC
     LIMIT 1`,
    [INITIAL_SUPERADMIN_EMAIL]
  );
  if (!res.rows.length) return null;
  const clientRow = res.rows[0];
  if (!clientRow.bot_enabled) return null;
  const result = await generateInventoryBotReply(clientRow, `${customerName} (${phone}): ${text}`, "whatsapp_incoming");
  return result.reply;
});

// ============================================================================
// EXPRESS APP + MIDDLEWARES
// ============================================================================
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "16mb" }));

function requireDb(req, res, next) {
  if (!pool || !dbReady) {
    return res.status(503).json({
      success: false,
      error: dbLastError || "Base de datos Neon aún conectando. Verifica DATABASE_URL en las Variables de Railway."
    });
  }
  next();
}

const authHits = new Map();
function authRateLimit(req, res, next) {
  const ip = req.ip || "unknown";
  const now = Date.now();
  const entry = authHits.get(ip) || { count: 0, resetAt: now + 60000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60000;
  }
  entry.count += 1;
  authHits.set(ip, entry);
  if (entry.count > 40) {
    return res.status(429).json({ success: false, error: "Demasiados intentos. Espera un minuto." });
  }
  next();
}

// Autenticación dual: Bearer JWT o X-API-Key (sk_live_...)
async function requireAuth(req, res, next) {
  if (!pool || !dbReady) return requireDb(req, res, next);
  try {
    const apiKeyHeader = req.headers["x-api-key"];
    const authHeader = req.headers.authorization || "";
    const rawApiKey =
      typeof apiKeyHeader === "string"
        ? apiKeyHeader.trim()
        : authHeader.startsWith("Bearer sk_live_")
          ? authHeader.slice(7).trim()
          : null;

    if (rawApiKey) {
      const tenantRow = await verifyTenantApiKey(rawApiKey);
      if (!tenantRow) return res.status(401).json({ success: false, error: "API Key inválida." });
      req.client = tenantRow;
      return next();
    }

    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    if (!token) {
      return res.status(401).json({ success: false, error: "Sesión requerida. Inicia sesión primero." });
    }
    const payload = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      `SELECT * FROM web_clients WHERE id = $1 OR tenant_id = $2 LIMIT 1`,
      [payload.clientId || "", payload.sub || ""]
    );
    if (!result.rows.length) {
      return res.status(401).json({ success: false, error: "Cuenta no encontrada." });
    }
    const row = result.rows[0];
    if (row.is_active === false) {
      return res.status(403).json({ success: false, error: "Tu cuenta fue suspendida por un administrador." });
    }
    req.client = row;
    req.rawJwt = token;
    next();
  } catch {
    return res.status(401).json({ success: false, error: "Token inválido o expirado." });
  }
}

function requireSuperadmin(req, res, next) {
  if (!req.client || req.client.role !== "SUPERADMIN") {
    return res.status(403).json({ success: false, error: "Acceso denegado: requiere rol Superadmin." });
  }
  next();
}

function requireActiveSubscription(req, res, next) {
  const lock = computeAccountLockState(req.client);
  if (lock.trialExpired) {
    triggerTrialExpiredEmailOnce(req.client).catch(() => {});
    return res.status(402).json({
      success: false,
      code: "TRIAL_EXPIRED",
      error: "Tu demo gratis de 7 días ha finalizado. Activa un plan para desbloquear tu cuenta y tu bot."
    });
  }
  next();
}

// ============================================================================
// HEALTH CHECK (SIEMPRE RESPONDE 200 PARA EVITAR CRASH-LOOP EN RAILWAY)
// ============================================================================
app.get("/api/health", async (_req, res) => {
  let dbStatus = "not_configured";
  if (pool) {
    try {
      await pool.query("SELECT 1");
      if (!dbReady) await ensureSchemaAndSeed().catch(() => {});
      dbStatus = "neon_connected";
    } catch (err) {
      dbStatus = "error: " + err.message;
    }
  }
  const wa = whatsappBot.getState();
  res.json({
    status: "ok",
    mode: "STANDALONE_INDEPENDENT",
    service: "sinkroo-standalone-platform",
    database: dbStatus,
    dbHint: dbLastError,
    whatsapp: { active: wa.active, status: wa.status, phone: wa.connectedPhone },
    aiEngine: getAiEngineStatus(),
    smtpConfigured: mailer.isSmtpConfigured(),
    bankProviders: Object.keys(BANK_PROVIDERS),
    timestamp: new Date().toISOString()
  });
});

app.get("/health", (_req, res) => res.redirect("/api/health"));

// ============================================================================
// TASA OFICIAL DEL DÓLAR BCV EN TIEMPO REAL (COTIZAVE CON CACHÉ DE 1 HORA)
// ============================================================================
app.get("/api/rates/bcv", async (_req, res) => {
  const data = await getLiveBcvRate(false);
  res.json({
    success: true,
    currency: "VES",
    base: "USD",
    rate: data.rate,
    effectiveDate: data.effectiveDate,
    updatedAt: data.updatedAt,
    source: data.source,
    cached: data.cached
  });
});

// ============================================================================
// 1. AUTENTICACIÓN: REGISTRO, LOGIN, PERFIL Y CAMBIO DE CONTRASEÑA
// ============================================================================
app.post("/api/auth/register", requireDb, authRateLimit, async (req, res) => {
  const {
    fullName,
    businessName,
    businessType = "RETAIL",
    email,
    phone = "",
    password,
    confirmPassword,
    planTier = "ESTANDAR",
    messageLimit = 500
  } = req.body || {};

  if (!fullName || !businessName || !email || !password) {
    return res.status(400).json({ success: false, error: "Completa nombre, negocio, correo y contraseña." });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ success: false, error: "La contraseña debe tener al menos 6 caracteres." });
  }
  if (typeof confirmPassword !== "undefined" && String(password) !== String(confirmPassword)) {
    return res.status(400).json({ success: false, error: "Las contraseñas no coinciden." });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const exists = await db.query(`SELECT id FROM web_clients WHERE email = $1 LIMIT 1`, [normalizedEmail]);
    if (exists.rows.length > 0) {
      await db.query("ROLLBACK");
      return res.status(409).json({ success: false, error: "Ya existe una cuenta registrada con ese correo." });
    }
    const clientRow = await createAccountInDb(db, {
      fullName,
      businessName,
      businessType,
      email: normalizedEmail,
      phone,
      password,
      planTier,
      messageLimit,
      role: "USER"
    });
    await db.query("COMMIT");
    recordUsage(clientRow.tenant_id, "API_CALL", "/api/auth/register", 0, 0);
    return res.status(201).json({
      success: true,
      token: signClientJwt(clientRow),
      client: sanitizeClient(clientRow)
    });
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    return res.status(500).json({ success: false, error: "Error registrando usuario: " + err.message });
  } finally {
    db.release();
  }
});

app.post("/api/auth/login", requireDb, authRateLimit, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, error: "Ingresa tu correo y contraseña." });
    }
    const normalizedEmail = String(email).trim().toLowerCase();
    const result = await pool.query(`SELECT * FROM web_clients WHERE email = $1 LIMIT 1`, [normalizedEmail]);
    if (!result.rows.length) {
      return res.status(401).json({ success: false, error: "Correo o contraseña incorrectos." });
    }
    const row = result.rows[0];
    if (row.is_active === false) {
      return res.status(403).json({ success: false, error: "Esta cuenta está suspendida." });
    }
    const valid = await verifyPassword(String(password), row.password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, error: "Correo o contraseña incorrectos." });
    }
    recordUsage(row.tenant_id, "API_CALL", "/api/auth/login", 0, 0);
    return res.json({
      success: true,
      token: signClientJwt(row),
      client: sanitizeClient(row)
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
  try {
    const [countRes, usageRes] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS total_products, COALESCE(SUM(s.quantity), 0)::int AS total_units
         FROM products p LEFT JOIN stocks s ON s.product_id = p.id
         WHERE p.tenant_id = $1 AND p.is_active = true`,
        [req.client.tenant_id]
      ),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE metric_type = 'API_CALL')::int AS api_calls,
           COUNT(*) FILTER (WHERE metric_type = 'CHATBOT_MSG')::int AS chatbot_msgs
         FROM usage_metrics WHERE tenant_id = $1`,
        [req.client.tenant_id]
      )
    ]);

    res.json({
      success: true,
      client: sanitizeClient(req.client),
      stats: {
        totalProducts: countRes.rows[0].total_products,
        totalUnits: countRes.rows[0].total_units,
        apiCalls: usageRes.rows[0].api_calls,
        chatbotMsgs: usageRes.rows[0].chatbot_msgs
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put("/api/auth/change-password", requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmNewPassword } = req.body || {};
    if (!currentPassword || !newPassword || !confirmNewPassword) {
      return res.status(400).json({ success: false, error: "Completa la contraseña actual, la nueva y su confirmación." });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ success: false, error: "La nueva contraseña debe tener al menos 6 caracteres." });
    }
    if (String(newPassword) !== String(confirmNewPassword)) {
      return res.status(400).json({ success: false, error: "La nueva contraseña y su confirmación no coinciden." });
    }
    const ok = await verifyPassword(String(currentPassword), req.client.password_hash);
    if (!ok) return res.status(401).json({ success: false, error: "La contraseña actual es incorrecta." });

    const newHash = await hashPassword(String(newPassword));
    await pool.query(`UPDATE web_clients SET password_hash = $1, updated_at = NOW() WHERE id = $2`, [
      newHash,
      req.client.id
    ]);
    await pool
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'PASSWORD_CHANGED', 'Cambio de contraseña realizado', '{}'::jsonb, NOW())`,
        [uuidv4(), req.client.tenant_id]
      )
      .catch(() => {});

    res.json({ success: true, message: "Contraseña actualizada correctamente." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 2. API BANCARIA PLUG-AND-PLAY + PAGOS
// ============================================================================
async function resolveEffectiveBankConfig(tenantId) {
  const tenantCfg = await pool.query(`SELECT * FROM bank_integrations WHERE tenant_id = $1 LIMIT 1`, [tenantId]);
  if (tenantCfg.rows.length) return tenantCfg.rows[0];
  const globalCfg = await pool.query(`SELECT * FROM bank_integrations WHERE scope = 'GLOBAL' LIMIT 1`);
  return globalCfg.rows[0] || null;
}

app.get("/api/bank/providers", (_req, res) => res.json({ success: true, providers: BANK_PROVIDERS }));

app.get("/api/bank/config", requireAuth, async (req, res) => {
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    res.json({ success: true, config: sanitizeBankConfig(cfg, req.client.tenant_id), providers: BANK_PROVIDERS });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

async function upsertBankConfigRow(scope, tenantId, body) {
  const {
    provider = "BNC",
    verificationMode = "MANUAL",
    apiBaseUrl = "",
    apiKey,
    clientSecret,
    merchantId = "",
    accountNumber = "",
    accountPhone = "",
    accountRif = "",
    autoApprove = true,
    ownerWhatsappPhones,
    whatsappAutoNotify = true,
    whatsappOnlyMode = false,
    pushApiKey
  } = body || {};

  const safeProvider = BANK_PROVIDERS[String(provider).toUpperCase()] ? String(provider).toUpperCase() : "BNC";
  const safeMode = ["MANUAL", "BANK_API", "SIMULATED"].includes(String(verificationMode).toUpperCase())
    ? String(verificationMode).toUpperCase()
    : "MANUAL";
  const cleanAccountNum = String(accountNumber || merchantId || "").replace(/\D/g, "");
  const cleanOwnerPhones = ownerWhatsappPhones !== undefined ? String(ownerWhatsappPhones || "").trim() : null;
  const cleanPushKey = pushApiKey ? String(pushApiKey).trim() : "";

  const existing =
    scope === "GLOBAL"
      ? await pool.query(`SELECT * FROM bank_integrations WHERE scope = 'GLOBAL' LIMIT 1`)
      : await pool.query(`SELECT * FROM bank_integrations WHERE tenant_id = $1 LIMIT 1`, [tenantId]);

  if (existing.rows.length) {
    const curr = existing.rows[0];
    const nextPushKey = cleanPushKey || curr.push_api_key || bncPush.generatePushApiKey();
    const nextOwnerPhones = cleanOwnerPhones !== null ? cleanOwnerPhones : curr.owner_whatsapp_phones || "";
    const saved = await pool.query(
      `UPDATE bank_integrations
       SET provider = $1, verification_mode = $2, api_base_url = $3,
           api_key = COALESCE(NULLIF($4, ''), api_key),
           client_secret = COALESCE(NULLIF($5, ''), client_secret),
           merchant_id = $6, account_number = $7, account_phone = $8, account_rif = $9,
           auto_approve = $10, owner_whatsapp_phones = $11, push_api_key = $12,
           whatsapp_auto_notify = $13, whatsapp_only_mode = $14, updated_at = NOW()
       WHERE id = $15 RETURNING *`,
      [
        safeProvider,
        safeMode,
        String(apiBaseUrl).trim(),
        apiKey ? String(apiKey).trim() : "",
        clientSecret ? String(clientSecret).trim() : "",
        String(merchantId).trim(),
        cleanAccountNum,
        String(accountPhone).trim(),
        String(accountRif).trim(),
        Boolean(autoApprove),
        nextOwnerPhones,
        nextPushKey,
        whatsappAutoNotify !== false,
        Boolean(whatsappOnlyMode),
        curr.id
      ]
    );
    return saved.rows[0];
  }

  const initialPushKey = cleanPushKey || bncPush.generatePushApiKey();
  const saved = await pool.query(
    `INSERT INTO bank_integrations
      (id, tenant_id, scope, provider, verification_mode, api_base_url, api_key, client_secret,
       merchant_id, account_number, account_phone, account_rif, auto_approve,
       owner_whatsapp_phones, push_api_key, whatsapp_auto_notify, whatsapp_only_mode, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW()) RETURNING *`,
    [
      uuidv4(),
      scope === "GLOBAL" ? null : tenantId,
      scope,
      safeProvider,
      safeMode,
      String(apiBaseUrl).trim(),
      apiKey ? String(apiKey).trim() : null,
      clientSecret ? String(clientSecret).trim() : null,
      String(merchantId).trim(),
      cleanAccountNum,
      String(accountPhone).trim(),
      String(accountRif).trim(),
      Boolean(autoApprove),
      cleanOwnerPhones || "",
      initialPushKey,
      whatsappAutoNotify !== false,
      Boolean(whatsappOnlyMode)
    ]
  );
  return saved.rows[0];
}

app.put("/api/bank/config", requireAuth, async (req, res) => {
  try {
    const savedRow = await upsertBankConfigRow("TENANT", req.client.tenant_id, req.body || {});
    recordUsage(req.client.tenant_id, "API_CALL", "/api/bank/config", 0, 0);
    res.json({ success: true, config: sanitizeBankConfig(savedRow, req.client.tenant_id) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 2.1 ENDPOINTS DIRECTOS API BNC (ESolutions v4.1: LogOn, Saldo, Historial, BCV, C2P)
// ============================================================================
app.post("/api/bnc/test", requireAuth, async (req, res) => {
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    const creds = bncClient.resolveBncCredentials(cfg);
    const welcome = await bncClient.checkWelcomeHome(creds);

    if (!creds.clientGUID || !creds.masterKey) {
      return res.json({
        success: true,
        connected: false,
        welcome,
        message: "Endpoint BNC verificado. Agrega tu ClientGUID y MasterKey de BNC en el formulario o Variables de Railway para probar Auth/LogOn."
      });
    }

    const logon = await bncClient.logOn(creds, true);
    let rates = null;
    let balance = null;
    try {
      rates = await bncClient.getExchangeRates(creds);
    } catch {}
    if (creds.clientID) {
      try {
        balance = await bncClient.getBalance(creds);
      } catch {}
    }

    res.json({
      success: true,
      connected: true,
      welcome,
      auth: { workingKeyObtained: Boolean(logon.workingKey), dayKey: logon.dayKey, message: logon.message },
      rates: rates ? rates.data : null,
      balance: balance ? balance.data : null
    });
  } catch (err) {
    res.status(500).json({ success: false, connected: false, error: err.message });
  }
});

app.get("/api/bnc/balance", requireAuth, async (req, res) => {
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    const out = await bncClient.getBalance(cfg);
    res.json({ success: out.ok, status: out.status, message: out.message, data: out.data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get("/api/bnc/history", requireAuth, async (req, res) => {
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    const out = await bncClient.getHistory(cfg);
    res.json({ success: out.ok, status: out.status, message: out.message, data: out.data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get("/api/bnc/rates", requireAuth, async (req, res) => {
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    const out = await bncClient.getExchangeRates(cfg);
    res.json({ success: out.ok, status: out.status, message: out.message, data: out.data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get("/api/bnc/banks", requireAuth, async (req, res) => {
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    const out = await bncClient.getBanks(cfg);
    res.json({ success: out.ok, status: out.status, message: out.message, data: out.data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post("/api/bnc/c2p", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    const out = await bncClient.sendC2P(cfg, req.body || {});
    recordUsage(req.client.tenant_id, "BANK_VERIFY", "/api/bnc/c2p", 0, 0);
    res.json({ success: out.ok, status: out.status, message: out.message, data: out.data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 2.2 BNC NotificationPush V2.0 (CERTIFICACIÓN DEV + PROD, PING, AUTH DUAL Y COLA POST-200)
// ============================================================================
async function processBncPushNotificationAsync(rawBody, environment, authMethod, hintedTenantId) {
  if (!pool || !dbReady) return;
  const validation = bncPush.parseAndValidatePushPayload(rawBody, environment);
  if (!validation.valid) {
    console.warn(`[BNC Push ${environment}] Payload inválido descartado post-200:`, validation.reason);
    return;
  }

  const d = validation.data;
  const targetBiz = await bncPush.resolveTargetTenantForPush(pool, d, hintedTenantId).catch(() => null);
  const tenantId = (targetBiz && targetBiz.tenant_id) || hintedTenantId || null;
  const initialStatus = d.environment === "DEV" ? "DEV_LOGGED" : "STORED_AVAILABLE";

  // Inserción idempotente con UNIQUE(dedup_key): bloquea cualquier duplicado por reintentos de BNC
  const inserted = await pool.query(
    `INSERT INTO bnc_push_notifications
      (id, dedup_key, environment, tenant_id, payment_type, origin_bank_reference, destiny_bank_reference,
       origin_bank_code, tx_date, tx_hour, currency_code, amount, commerce_id, commerce_phone,
       client_phone, client_id, concept, debtor_account, debtor_id, creditor_account,
       auth_method, process_status, raw_payload, received_at, processed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb,NOW(),NOW())
     ON CONFLICT (dedup_key) DO NOTHING
     RETURNING *`,
    [
      uuidv4(),
      d.dedupKey,
      d.environment,
      tenantId,
      d.paymentType,
      d.originBankReference,
      d.destinyBankReference,
      d.originBankCode,
      d.txDate,
      d.txHour,
      d.currencyCode,
      d.amount,
      d.commerceId,
      d.commercePhone,
      d.clientPhone,
      d.clientId,
      d.concept,
      d.debtorAccount,
      d.debtorId,
      d.creditorAccount,
      authMethod || "API_KEY",
      initialStatus,
      JSON.stringify(d.rawPayload)
    ]
  );

  if (!inserted.rows.length) {
    console.log(`[BNC Push ${d.environment}] Notificación duplicada ignorada de forma segura (Ref: ${d.originBankReference}).`);
    return;
  }

  const pushRow = inserted.rows[0];
  if (tenantId) {
    recordUsage(tenantId, "BANK_VERIFY", `bnc_push_${d.environment.toLowerCase()}`, 0, 0);
  }

  // Regla obligatoria BNC: en DEV jamás se toca stock ni pedidos de producción
  if (d.environment === "DEV") {
    console.log(`[BNC Push DEV] Notificación de certificación registrada OK (${d.paymentType} · Ref ${d.originBankReference} · Bs ${d.amount}).`);
    return;
  }

  // En PROD: conciliar automáticamente con cualquier pago PENDING que coincida en referencia o teléfono+monto
  let matchedPending = null;
  if (tenantId) {
    const cleanRef = bncPush.normalizeDigits(d.originBankReference || d.destinyBankReference);
    const last6 = cleanRef.slice(-6);
    const pendRes = await pool.query(
      `SELECT * FROM pending_payments
       WHERE tenant_id = $1 AND status = 'PENDING'
       ORDER BY created_at DESC LIMIT 20`,
      [tenantId]
    );
    const pushPhone10 = bncPush.last10Digits(d.clientPhone);

    for (const p of pendRes.rows) {
      const pRef = bncPush.normalizeDigits(p.reference);
      const refMatches =
        (cleanRef && pRef && (pRef === cleanRef || (last6.length >= 6 && pRef.slice(-6) === last6)));
      const pAmt = Number(p.amount_bs || 0);
      const amtMatches = pAmt > 0 && Math.abs(pAmt - d.amount) / pAmt <= 0.02;
      const phoneMatches = pushPhone10 && p.customer_phone && bncPush.last10Digits(p.customer_phone) === pushPhone10;

      if (refMatches || (phoneMatches && amtMatches)) {
        matchedPending = p;
        break;
      }
    }
  }

  if (matchedPending) {
    const approved = await approvePendingPaymentAtomic(tenantId, matchedPending.id, "AUTO:BNC_PUSH_V2");
    if (approved.ok) {
      await pool.query(
        `UPDATE bnc_push_notifications
         SET process_status = 'MATCHED_AUTO', matched_payment_id = $1, matched_note = $2, processed_at = NOW()
         WHERE id = $3`,
        [matchedPending.id, `Conciliado automático con ${matchedPending.order_code}`, pushRow.id]
      );
      await whatsappValidator.notifyBusinessOwnersViaWhatsApp(
        pool,
        whatsappBot,
        tenantId,
        [
          `*PAGO CONCILIADO EN TIEMPO REAL (BNC Push V2.0)*`,
          `Pedido: *${matchedPending.order_code}* · Ref *#${d.originBankReference || d.destinyBankReference}*`,
          `Tipo: *${d.paymentType}* · Monto: *Bs ${d.amount.toFixed(2)}*`,
          `Producto: ${matchedPending.quantity}x ${matchedPending.product_name}`,
          `Stock oficial: ${approved.stockDeducted ? `Descontado (restan ${approved.remainingStock})` : "Actualizado"}`,
          `Cliente notificado: ${approved.whatsappNotified ? "Sí" : "N/A"}`
        ].join("\n")
      );
      return;
    }
  }

  // Si aún no existía un pedido pendiente (pago directo en tienda o previo al mensaje), avisar al WhatsApp del dueño AL INSTANTE
  if (tenantId) {
    broadcastPaymentEvent(tenantId, "bnc_push_received", {
      id: pushRow.id,
      paymentType: d.paymentType,
      reference: d.originBankReference || d.destinyBankReference,
      amount: d.amount,
      originBankCode: d.originBankCode,
      clientPhone: d.clientPhone,
      concept: d.concept,
      receivedAt: pushRow.received_at
    });

    await whatsappValidator.notifyBusinessOwnersViaWhatsApp(
      pool,
      whatsappBot,
      tenantId,
      [
        `*INGRESO BNC RECIBIDO EN VIVO (Push V2.0)*`,
        `Tipo: *${d.paymentType}* · Monto: *Bs ${d.amount.toFixed(2)}*`,
        `Ref Origen: *#${d.originBankReference || "N/D"}*${d.destinyBankReference ? ` · Ref BNC: *${d.destinyBankReference}*` : ""}`,
        `Banco Origen: *${d.originBankCode}*`,
        d.clientPhone ? `Teléfono Pagador: ${d.clientPhone}` : null,
        d.debtorId ? `CI/RIF Pagador: ${d.debtorId}` : null,
        d.concept ? `Concepto: ${d.concept}` : null,
        `Disponible para validación inmediata desde WhatsApp (*validar ${d.originBankReference || d.destinyBankReference}*).`
      ].filter(Boolean).join("\n")
    );
  }
}

function createBncPushAuthHandler(environment) {
  return async (req, res) => {
    try {
      const body = req.body || {};
      const login = body.Login !== undefined ? body.Login : body.login;
      const password = body.Password !== undefined ? body.Password : body.password;
      const explicitTenantId = (req.params && req.params.tenantId) || null;
      const auth = await bncPush.authenticatePushLoginCredentials(pool, login, password, explicitTenantId);
      if (!auth.ok) {
        // Regla BNC: HTTP 400 + string descriptivo si las credenciales son inválidas
        return res.status(400).type("text/plain; charset=utf-8").send(auth.error);
      }
      const token = bncPush.signBncPushJwt(auth.login, environment, auth.tenantId);
      // Regla BNC: HTTP 200 + token en texto plano
      return res.status(200).type("text/plain; charset=utf-8").send(token);
    } catch (err) {
      return res.status(400).type("text/plain; charset=utf-8").send(`Error de autenticación: ${err.message}`);
    }
  };
}

function createBncPushWebhookHandler(environment) {
  return async (req, res) => {
    // 1) Ping inicial automático de certificación BNC (GET / HEAD / OPTIONS / POST ping -> 200 OK inmediato)
    if (bncPush.isPingPayload(req)) {
      return res.status(200).json({
        ok: true,
        ping: "pong",
        service: "SINKROO BNC NotificationPush V2.0",
        environment,
        timestamp: new Date().toISOString()
      });
    }

    // 2) Autenticación obligatoria (x-api-key o Authorization: Bearer <jwt>) -> 401 texto plano si falla
    const explicitTenantId = (req.params && req.params.tenantId) || null;
    const auth = await bncPush.authenticatePushNotificationRequest(req, pool, explicitTenantId);
    if (!auth.ok) {
      return res.status(401).type("text/plain; charset=utf-8").send(auth.error);
    }

    // 3) Regla crítica BNC: confirmar recepción INMEDIATAMENTE con HTTP 200 OK antes de cualquier lógica interna
    const payloadCopy = req.body ? JSON.parse(JSON.stringify(req.body)) : {};
    res.status(200).json({
      ok: true,
      received: true,
      environment,
      timestamp: new Date().toISOString()
    });

    // 4) Procesamiento riguroso, deduplicación, stock y WhatsApp DESPUÉS de responder 200 OK
    setImmediate(() => {
      processBncPushNotificationAsync(payloadCopy, environment, auth.method, auth.matchedTenantId).catch((err) => {
        console.error(`[BNC Push ${environment}] Error post-200:`, err.message);
      });
    });
  };
}

// Rutas oficiales Ambiente PRODUCCIÓN (Certificación BNC)
app.post("/api/bnc/push/auth", createBncPushAuthHandler("PROD"));
app.all("/api/bnc/push/notifications", createBncPushWebhookHandler("PROD"));

// Rutas oficiales Ambiente DESARROLLO / QA (Certificación BNC obligatoria)
app.post("/api/bnc/push/dev/auth", createBncPushAuthHandler("DEV"));
app.all("/api/bnc/push/dev/notifications", createBncPushWebhookHandler("DEV"));

// Rutas dedicadas por negocio afiliado (Multi-Tenant)
app.post("/api/bnc/push/tenant/:tenantId/auth", createBncPushAuthHandler("PROD"));
app.all("/api/bnc/push/tenant/:tenantId/notifications", createBncPushWebhookHandler("PROD"));
app.all("/api/bnc/push/tenant/:tenantId/dev/notifications", createBncPushWebhookHandler("DEV"));

// Consulta de historial Push y URLs de certificación desde Dashboard / Admin
app.get("/api/bnc/push/logs", requireAuth, async (req, res) => {
  try {
    const isSuper = req.client.role === "SUPERADMIN";
    const envFilter = String((req.query && req.query.env) || "").toUpperCase();
    const limit = Math.min(100, Math.max(1, parseInt(req.query && req.query.limit, 10) || 30));
    const where = [];
    const params = [];
    if (!isSuper) {
      params.push(req.client.tenant_id);
      where.push(`(tenant_id = $${params.length} OR tenant_id IS NULL)`);
    }
    if (envFilter === "DEV" || envFilter === "PROD") {
      params.push(envFilter);
      where.push(`environment = $${params.length}`);
    }
    params.push(limit);
    const sql = `SELECT id, environment, tenant_id, payment_type, origin_bank_reference, destiny_bank_reference,
                        origin_bank_code, tx_date, tx_hour, currency_code, amount, commerce_id, commerce_phone,
                        client_phone, concept, debtor_id, creditor_account, auth_method, process_status,
                        matched_payment_id, matched_note, received_at, processed_at
                 FROM bnc_push_notifications
                 ${where.length ? "WHERE " + where.join(" AND ") : ""}
                 ORDER BY received_at DESC LIMIT $${params.length}`;
    const rows = await pool.query(sql, params);
    const publicBase = `${req.protocol}://${req.get("host")}`;
    res.json({
      success: true,
      endpoints: bncPush.buildPushEndpointsSummary(process.env.APP_PUBLIC_URL || publicBase, req.client.tenant_id),
      notifications: rows.rows
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/bnc/push/generate-key", requireAuth, async (req, res) => {
  try {
    const targetTenantId =
      req.client.role === "SUPERADMIN" && req.body && req.body.tenantId
        ? String(req.body.tenantId).trim()
        : req.client.tenant_id;
    const newKey = bncPush.generatePushApiKey();
    const existing = await pool.query(`SELECT id FROM bank_integrations WHERE tenant_id = $1 LIMIT 1`, [targetTenantId]);
    if (existing.rows.length) {
      await pool.query(`UPDATE bank_integrations SET push_api_key = $1, updated_at = NOW() WHERE id = $2`, [
        newKey,
        existing.rows[0].id
      ]);
    } else {
      await upsertBankConfigRow("TENANT", targetTenantId, { provider: "BNC", pushApiKey: newKey });
    }
    res.json({
      success: true,
      pushApiKey: newKey,
      endpoints: bncPush.buildPushEndpointsSummary(process.env.APP_PUBLIC_URL, targetTenantId),
      message: "Nueva x-api-key generada para BNC NotificationPush V2.0. Cópiala ahora para entregarla al BNC."
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/bnc/push/simulate-dev", requireAuth, async (req, res) => {
  try {
    const sample = Object.assign(
      {
        PaymentType: "P2P",
        OriginBankReference: String(Math.floor(10000000 + Math.random() * 89999999)),
        DestinyBankReference: String(Math.floor(10000000 + Math.random() * 89999999)),
        OriginBankCode: "0105",
        ClientID: "V12345678",
        Hour: new Date().toISOString().slice(11, 16).replace(":", ""),
        CurrencyCode: "0928",
        Amount: "150.00",
        Date: new Date().toISOString().slice(0, 10).replace(/-/g, ""),
        CommerceID: req.client.account_rif || "J500000001",
        CommercePhone: "00584246003606",
        ClientPhone: "00584121234567",
        Concept: "Prueba certificacion DEV SINKROO"
      },
      req.body || {}
    );
    await processBncPushNotificationAsync(sample, "DEV", "SIMULATE_DEV", req.client.tenant_id);
    res.json({
      success: true,
      message: `Notificación DEV simulada y deduplicada correctamente (Ref #${sample.OriginBankReference}).`,
      sample
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/bank/verify-payment", requireAuth, async (req, res) => {
  const started = Date.now();
  try {
    const cfg = await resolveEffectiveBankConfig(req.client.tenant_id);
    const result = await verifyBankPayment(cfg, req.body || {});
    recordUsage(req.client.tenant_id, "BANK_VERIFY", "/api/bank/verify-payment", 0, Date.now() - started);
    await pool
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'BANK_PAYMENT_VERIFY', $3, $4::jsonb, NOW())`,
        [uuidv4(), req.client.tenant_id, result.message, JSON.stringify(result)]
      )
      .catch(() => {});
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/payments/confirm", requireAuth, async (req, res) => {
  const { planTier = "PRO", messageLimit = 1500, reference, originBank = "Mercantil (0105)", amountUsd = 49, amountBs = 0 } = req.body || {};
  if (!reference || String(reference).trim().length < 4) {
    return res.status(400).json({ success: false, error: "Referencia de pago inválida." });
  }
  const safePlan = ["ESTANDAR", "PRO", "GOLD"].includes(String(planTier).toUpperCase())
    ? String(planTier).toUpperCase()
    : "PRO";
  const safeLimit = sanitizeMessageLimit(messageLimit, req.client.role);
  const prismaPlan = safePlan === "ESTANDAR" ? "LITE" : "PRO";

  const globalBank = await pool.query(`SELECT * FROM bank_integrations WHERE scope = 'GLOBAL' LIMIT 1`);
  const bankCheck = await verifyBankPayment(globalBank.rows[0] || null, {
    reference, amountUsd, amountBs, payerPhone: req.client.phone
  });

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const updated = await db.query(
      `UPDATE web_clients
       SET plan_tier = $1, payment_status = 'PAID', payment_reference = $2,
           message_limit = $3, messages_used = 0, billing_cycle_start = NOW(),
           quota_alert_sent_at = NULL, trial_ends_at = NULL, trial_alert_sent_at = NULL,
           updated_at = NOW()
       WHERE id = $4 RETURNING *`,
      [safePlan, String(reference).trim(), safeLimit, req.client.id]
    );
    await db.query(`UPDATE tenants SET plan = $1::"PlanType", updated_at = NOW() WHERE id = $2`, [
      prismaPlan, req.client.tenant_id
    ]);
    await db
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'PLAN_PAYMENT_REGISTERED', $3, $4::jsonb, NOW())`,
        [
          uuidv4(), req.client.tenant_id,
          `Pago Móvil Plan ${safePlan} Ref #${String(reference).trim()} (${bankCheck.status})`,
          JSON.stringify({ planTier: safePlan, originBank, amountUsd, reference, bankCheck })
        ]
      )
      .catch(() => {});
    await db.query("COMMIT");
    recordUsage(req.client.tenant_id, "API_CALL", "/api/payments/confirm", 0, 0);
    return res.json({ success: true, client: sanitizeClient(updated.rows[0]), bankVerification: bankCheck });
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    return res.status(500).json({ success: false, error: err.message });
  } finally {
    db.release();
  }
});

// ============================================================================
// 2.5 ALERTAS DE PAGO EN TIEMPO REAL (VALIDACIÓN MANUAL -> LIBERAR STOCK)
// ============================================================================
app.get("/api/payments/alerts/stream", async (req, res) => {
  if (!pool || !dbReady) return res.status(503).end();
  const token = String(req.query.token || "").trim();
  if (!token) return res.status(401).end();

  let tenantId = null;
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      `SELECT tenant_id, is_active FROM web_clients WHERE id = $1 OR tenant_id = $2 LIMIT 1`,
      [payload.clientId || "", payload.sub || ""]
    );
    if (!result.rows.length || result.rows[0].is_active === false) return res.status(401).end();
    tenantId = result.rows[0].tenant_id;
  } catch {
    return res.status(401).end();
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  addPaymentSseClient(tenantId, res);
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, tenantId })}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(`: ping\n\n`);
    } catch {
      clearInterval(keepAlive);
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(keepAlive);
    removePaymentSseClient(tenantId, res);
  });
});

app.get("/api/payments/pending", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM pending_payments
       WHERE tenant_id = $1
       ORDER BY (CASE WHEN status = 'PENDING' THEN 0 ELSE 1 END), created_at DESC
       LIMIT 40`,
      [req.client.tenant_id]
    );
    const items = result.rows.map(sanitizePendingPayment);
    const pendingCount = items.filter((p) => p.status === "PENDING").length;
    res.json({ success: true, pendingCount, items });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/payments/pending", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const {
      customerName = "Cliente Pago Móvil",
      customerPhone = "",
      productId = null,
      productName,
      sku = "",
      quantity = 1,
      amountUsd,
      reference,
      originBank = "Pago Móvil",
      receiptNote = ""
    } = req.body || {};

    if (!reference || String(reference).trim().length < 4) {
      return res.status(400).json({ success: false, error: "Indica un número de referencia válido (mínimo 4 dígitos)." });
    }

    let resolvedProd = null;
    if (productId) {
      const pRes = await pool.query(
        `SELECT id, sku, name, base_price FROM products WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [productId, req.client.tenant_id]
      );
      if (pRes.rows.length) resolvedProd = pRes.rows[0];
    } else if (!productName) {
      const firstProd = await pool.query(
        `SELECT id, sku, name, base_price FROM products WHERE tenant_id = $1 AND is_active = true ORDER BY updated_at DESC LIMIT 1`,
        [req.client.tenant_id]
      );
      if (firstProd.rows.length) resolvedProd = firstProd.rows[0];
    }

    const qty = Math.max(1, parseInt(quantity, 10) || 1);
    const finalName = productName || (resolvedProd ? resolvedProd.name : "Pedido por validar");
    const finalSku = sku || (resolvedProd ? resolvedProd.sku : "");
    const finalPriceUsd =
      Number(amountUsd) > 0
        ? Number(amountUsd)
        : resolvedProd
          ? Number((Number(resolvedProd.base_price) * qty).toFixed(2))
          : 15.0;

    const payment = await createPendingPaymentAlert(req.client.tenant_id, {
      customerName,
      customerPhone,
      productId: resolvedProd ? resolvedProd.id : productId,
      productName: finalName,
      sku: finalSku,
      quantity: qty,
      amountUsd: finalPriceUsd,
      reference,
      originBank,
      receiptNote
    });

    recordUsage(req.client.tenant_id, "API_CALL", "/api/payments/pending", 0, 0);
    res.status(201).json({ success: true, payment });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

async function approvePendingPaymentAtomic(tenantId, paymentId, actorLabel) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const payRes = await db.query(
      `SELECT * FROM pending_payments WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [paymentId, tenantId]
    );
    if (!payRes.rows.length) {
      await db.query("ROLLBACK");
      return { ok: false, statusCode: 404, error: "Alerta de pago no encontrada." };
    }
    const row = payRes.rows[0];
    if (row.status !== "PENDING") {
      await db.query("ROLLBACK");
      return { ok: false, statusCode: 409, error: `Este pago ya fue marcado como ${row.status}.` };
    }

    let stockDeducted = false;
    let remainingStock = null;

    let targetProductId = row.product_id;
    if (!targetProductId && row.sku) {
      const bySku = await db.query(
        `SELECT id FROM products WHERE tenant_id = $1 AND sku = $2 AND is_active = true LIMIT 1`,
        [tenantId, row.sku]
      );
      if (bySku.rows.length) targetProductId = bySku.rows[0].id;
    }
    if (!targetProductId && row.product_name) {
      const byName = await db.query(
        `SELECT id FROM products WHERE tenant_id = $1 AND LOWER(name) = LOWER($2) AND is_active = true LIMIT 1`,
        [tenantId, row.product_name]
      );
      if (byName.rows.length) targetProductId = byName.rows[0].id;
    }

    if (targetProductId) {
      const stockRes = await db.query(
        `SELECT id, quantity FROM stocks WHERE product_id = $1 ORDER BY quantity DESC LIMIT 1 FOR UPDATE`,
        [targetProductId]
      );
      if (stockRes.rows.length) {
        const currentQty = Number(stockRes.rows[0].quantity || 0);
        const deductQty = Math.max(1, Number(row.quantity || 1));
        const nextQty = Math.max(0, currentQty - deductQty);
        await db.query(`UPDATE stocks SET quantity = $1, updated_at = NOW() WHERE id = $2`, [
          nextQty,
          stockRes.rows[0].id
        ]);
        stockDeducted = true;
        remainingStock = nextQty;
      }
    }

    const updated = await db.query(
      `UPDATE pending_payments
       SET status = 'APPROVED', stock_deducted = $1, validated_by = $2, validated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [stockDeducted, actorLabel || "SYSTEM", row.id]
    );

    const bizRes = await db.query(`SELECT business_name FROM web_clients WHERE tenant_id = $1 LIMIT 1`, [tenantId]);
    const bizName = (bizRes.rows[0] && bizRes.rows[0].business_name) || "SINKR∞";

    await db
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'PAYMENT_APPROVED_STOCK_DEDUCTED', $3, $4::jsonb, NOW())`,
        [
          uuidv4(),
          tenantId,
          `Pago Ref #${row.reference} aprobado por ${actorLabel} (${row.quantity}x ${row.product_name})${stockDeducted ? ` · Stock restante: ${remainingStock}` : ""}`,
          JSON.stringify({ orderCode: row.order_code, reference: row.reference, stockDeducted, remainingStock, actor: actorLabel })
        ]
      )
      .catch(() => {});

    await db.query("COMMIT");
    invalidateTenantInventoryCache(tenantId);

    const payment = sanitizePendingPayment(updated.rows[0]);
    broadcastPaymentEvent(tenantId, "payment_updated", payment);

    let whatsappNotified = false;
    if (payment.customerPhone) {
      whatsappNotified = await whatsappBot.sendTextMessage(
        payment.customerPhone,
        `¡Pago verificado! Ref *#${payment.reference}* (Pedido *${payment.orderCode}*). Tu pedido de *${payment.quantity}x ${payment.productName}* ha sido liberado y confirmado. ¡Gracias por comprar en ${bizName}!`
      );
    }

    return {
      ok: true,
      payment,
      stockDeducted,
      remainingStock,
      whatsappNotified,
      message: stockDeducted
        ? `Pago #${payment.reference} aprobado y descontado del stock oficial (quedan ${remainingStock} unid.).`
        : `Pago #${payment.reference} aprobado correctamente.`
    };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    return { ok: false, statusCode: 500, error: err.message };
  } finally {
    db.release();
  }
}

async function rejectPendingPaymentAtomic(tenantId, paymentId, actorLabel, reason) {
  try {
    const cleanReason = String(reason || "Referencia no encontrada en banco").trim();
    const updated = await pool.query(
      `UPDATE pending_payments
       SET status = 'REJECTED', validated_by = $1, validated_at = NOW(), receipt_note = COALESCE(NULLIF($2, ''), receipt_note)
       WHERE id = $3 AND tenant_id = $4 AND status = 'PENDING'
       RETURNING *`,
      [actorLabel || "SYSTEM", cleanReason, paymentId, tenantId]
    );
    if (!updated.rows.length) {
      return { ok: false, statusCode: 404, error: "Pago pendiente no encontrado o ya procesado." };
    }
    const payment = sanitizePendingPayment(updated.rows[0]);
    broadcastPaymentEvent(tenantId, "payment_updated", payment);

    if (payment.customerPhone) {
      whatsappBot
        .sendTextMessage(
          payment.customerPhone,
          `Hola, no pudimos confirmar el Pago Móvil Ref *#${payment.reference}* para el pedido *${payment.orderCode}*. Por favor verifica los dígitos de tu comprobante y envíanoslo nuevamente.`
        )
        .catch(() => {});
    }

    return {
      ok: true,
      payment,
      message: `Pago #${payment.reference} rechazado. El stock no fue modificado.`
    };
  } catch (err) {
    return { ok: false, statusCode: 500, error: err.message };
  }
}

app.post("/api/payments/pending/:id/approve", requireAuth, requireActiveSubscription, async (req, res) => {
  const result = await approvePendingPaymentAtomic(req.client.tenant_id, req.params.id, req.client.email);
  if (!result.ok) {
    return res.status(result.statusCode || 500).json({ success: false, error: result.error });
  }
  res.json({
    success: true,
    payment: result.payment,
    stockDeducted: result.stockDeducted,
    remainingStock: result.remainingStock,
    whatsappNotified: result.whatsappNotified,
    message: result.message
  });
});

app.post("/api/payments/pending/:id/reject", requireAuth, requireActiveSubscription, async (req, res) => {
  const reason = String((req.body && req.body.reason) || "Referencia no encontrada en banco").trim();
  const result = await rejectPendingPaymentAtomic(req.client.tenant_id, req.params.id, req.client.email, reason);
  if (!result.ok) {
    return res.status(result.statusCode || 500).json({ success: false, error: result.error });
  }
  res.json({ success: true, payment: result.payment, message: result.message });
});

// ============================================================================
// 3. INVENTARIO DEL CLIENTE (NEON `products` + `stocks`)
// ============================================================================
async function upsertProductsForTenant(tenantId, items) {
  const db = await pool.connect();
  let imported = 0;
  try {
    await db.query("BEGIN");
    const branchId = await ensureMainBranch(db, tenantId);
    for (const raw of items) {
      const name = String(raw.name || "").trim();
      const price = Number(raw.price);
      const quantity = Math.max(0, parseInt(raw.quantity, 10) || 0);
      if (!name || !Number.isFinite(price) || price <= 0) continue;

      const sku =
        String(raw.sku || "").trim() ||
        `SKU-${name.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 6)}-${Math.floor(100 + Math.random() * 900)}`;
      const activeIngredient = String(raw.activeIngredient || raw.category || "GENERAL").trim();
      const laboratory = String(raw.laboratory || raw.brand || "Catálogo Cliente").trim();
      const presentation = String(raw.presentation || "Unidad").trim();
      const description = raw.description ? String(raw.description).trim() : null;
      const origin = ["NATIONAL", "INDIAN", "IMPORTED_OTHER"].includes(String(raw.origin || "").toUpperCase())
        ? String(raw.origin).toUpperCase()
        : "NATIONAL";

      const existing = await db.query(
        `SELECT id FROM products WHERE sku = $1 AND tenant_id = $2 LIMIT 1`,
        [sku, tenantId]
      );
      let productId;
      if (existing.rows.length > 0) {
        productId = existing.rows[0].id;
        await db.query(
          `UPDATE products
           SET name = $1, description = $2, active_ingredient = $3, laboratory = $4,
               presentation = $5, origin = $6::"MedicineOrigin", base_price = $7,
               is_active = true, updated_at = NOW()
           WHERE id = $8`,
          [name, description, activeIngredient, laboratory, presentation, origin, price, productId]
        );
      } else {
        productId = uuidv4();
        await db.query(
          `INSERT INTO products
            (id, sku, name, description, active_ingredient, laboratory, presentation, origin,
             is_national_distribution, base_price, is_active, tenant_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::"MedicineOrigin", true, $9, true, $10, NOW(), NOW())`,
          [productId, sku, name, description, activeIngredient, laboratory, presentation, origin, price, tenantId]
        );
      }

      const stockRow = await db.query(
        `SELECT id FROM stocks WHERE product_id = $1 AND branch_id = $2 LIMIT 1`,
        [productId, branchId]
      );
      if (stockRow.rows.length > 0) {
        await db.query(`UPDATE stocks SET quantity = $1, updated_at = NOW() WHERE id = $2`, [
          quantity, stockRow.rows[0].id
        ]);
      } else {
        await db.query(
          `INSERT INTO stocks (id, product_id, branch_id, quantity, min_qty, updated_at)
           VALUES ($1, $2, $3, $4, 5, NOW())`,
          [uuidv4(), productId, branchId, quantity]
        );
      }
      imported += 1;
    }
    await db.query("COMMIT");
    invalidateTenantInventoryCache(tenantId);
    return imported;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

function normalizeHeaderKey(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function parseNumericPrice(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  const cleaned = String(val || "")
    .replace(/[^0-9.,-]/g, "")
    .trim();
  if (!cleaned) return NaN;
  // Si trae coma y punto, decidir cuál es decimal
  if (cleaned.includes(",") && cleaned.includes(".")) {
    if (cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")) {
      return Number(cleaned.replace(/\./g, "").replace(",", "."));
    }
    return Number(cleaned.replace(/,/g, ""));
  }
  if (cleaned.includes(",")) {
    const parts = cleaned.split(",");
    if (parts[parts.length - 1].length <= 2) {
      return Number(cleaned.replace(",", "."));
    }
    return Number(cleaned.replace(/,/g, ""));
  }
  return Number(cleaned);
}

function mapObjectRowToProduct(rawObj) {
  if (!rawObj || typeof rawObj !== "object") return null;
  const norm = {};
  Object.keys(rawObj).forEach((k) => {
    norm[normalizeHeaderKey(k)] = rawObj[k];
  });

  const pick = (keys) => {
    for (let i = 0; i < keys.length; i++) {
      const v = norm[keys[i]];
      if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
    }
    return "";
  };

  const name = pick([
    "nombre", "producto", "articulo", "descripcion", "item", "name", "product", "title", "nombreproducto", "descripcionproducto"
  ]);
  const priceRaw = pick([
    "precio", "price", "preciousd", "pvp", "valor", "costo", "monto", "preciounitario", "unitprice", "preciooferta"
  ]);
  const price = parseNumericPrice(priceRaw);
  if (!name || !Number.isFinite(price) || price <= 0) return null;

  const qtyRaw = pick(["stock", "cantidad", "existencia", "existencias", "qty", "quantity", "disponible", "unidades", "inventario"]);
  const parsedQty = parseInt(String(qtyRaw).replace(/\D/g, ""), 10);

  return {
    sku: pick(["sku", "codigo", "cod", "ref", "referencia", "id", "codigoproducto"]),
    name,
    price,
    quantity: Number.isFinite(parsedQty) ? parsedQty : 10,
    activeIngredient: pick(["categoria", "category", "linea", "principio", "principioactivo", "rubro", "departamento", "grupo"]) || "GENERAL",
    presentation: pick(["presentacion", "presentation", "empaque", "unidad", "formato", "medida"]) || "Unidad",
    laboratory: pick(["marca", "laboratorio", "laboratory", "brand", "fabricante", "proveedor"]) || "Catálogo Cliente"
  };
}

function parseExcelBuffer(buffer) {
  let XLSX;
  try {
    XLSX = require("xlsx");
  } catch (err) {
    throw new Error("Dependencia xlsx no instalada aún. Ejecuta npm install.");
  }
  const wb = XLSX.read(buffer, { type: "buffer" });
  const sheetName = (wb.SheetNames || []).find((n) => wb.Sheets[n]);
  if (!sheetName) return [];
  const ws = wb.Sheets[sheetName];

  // 1) Intento estándar con encabezados en la primera fila
  const directRows = XLSX.utils.sheet_to_json(ws, { defval: "" });
  const directItems = directRows.map(mapObjectRowToProduct).filter(Boolean);
  if (directItems.length > 0) return directItems;

  // 2) Fallback: buscar fila de encabezado en las primeras 10 filas (para archivos con título arriba)
  const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
  let headerIdx = -1;
  for (let r = 0; r < Math.min(10, matrix.length); r++) {
    const joined = matrix[r].map(normalizeHeaderKey).join(" ");
    if (/(nombre|producto|articulo|descripcion|name)/.test(joined) && /(precio|price|pvp|valor|costo)/.test(joined)) {
      headerIdx = r;
      break;
    }
  }
  if (headerIdx >= 0) {
    const headers = matrix[headerIdx].map((h) => String(h || "").trim());
    const items = [];
    for (let r = headerIdx + 1; r < matrix.length; r++) {
      const row = matrix[r];
      if (!row || !row.length) continue;
      const obj = {};
      for (let c = 0; c < headers.length; c++) {
        if (headers[c]) obj[headers[c]] = row[c];
      }
      const mapped = mapObjectRowToProduct(obj);
      if (mapped) items.push(mapped);
    }
    if (items.length > 0) return items;
  }

  // 3) Fallback posicional (sku, nombre, precio, stock) o (nombre, precio, stock)
  const fallback = [];
  for (let r = 0; r < matrix.length; r++) {
    const cols = (matrix[r] || []).map((c) => String(c || "").trim()).filter(Boolean);
    if (cols.length < 2) continue;
    const p2 = parseNumericPrice(cols[2]);
    const p1 = parseNumericPrice(cols[1]);
    if (cols.length >= 3 && Number.isFinite(p2) && p2 > 0) {
      fallback.push({
        sku: cols[0],
        name: cols[1],
        price: p2,
        quantity: parseInt(cols[3] || "10", 10) || 10,
        activeIngredient: cols[4] || "GENERAL",
        presentation: cols[5] || "Unidad",
        laboratory: cols[6] || "Catálogo Cliente"
      });
    } else if (Number.isFinite(p1) && p1 > 0 && cols[0].length > 2) {
      fallback.push({
        sku: "",
        name: cols[0],
        price: p1,
        quantity: parseInt(cols[2] || "10", 10) || 10,
        activeIngredient: "GENERAL",
        presentation: "Unidad",
        laboratory: "Catálogo Cliente"
      });
    }
  }
  return fallback;
}

function parsePdfLinesHeuristic(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length >= 5);

  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(sku|codigo|código|producto|nombre|descripcion|descripción|lista de precios|pagina|página|total)/i.test(line)) {
      continue;
    }

    // Formato delimitado por | o ; o tab
    if (line.includes("|") || line.includes(";")) {
      const sep = line.includes("|") ? "|" : ";";
      const cols = line.split(sep).map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 2) {
        const p2 = cols[2] ? parseNumericPrice(cols[2]) : NaN;
        const p1 = parseNumericPrice(cols[1]);
        if (Number.isFinite(p2) && p2 > 0) {
          items.push({
            sku: cols[0],
            name: cols[1],
            price: p2,
            quantity: parseInt(cols[3] || "10", 10) || 10,
            activeIngredient: cols[4] || "GENERAL",
            presentation: cols[5] || "Unidad"
          });
          continue;
        }
        if (Number.isFinite(p1) && p1 > 0) {
          items.push({
            sku: "",
            name: cols[0],
            price: p1,
            quantity: parseInt(cols[2] || "10", 10) || 10,
            activeIngredient: "GENERAL",
            presentation: "Unidad"
          });
          continue;
        }
      }
    }

    // Formato libre típico de catálogos PDF: "[SKU] Nombre del producto ... $12.50 [stock]"
    const m = line.match(/^(?:([A-Z0-9_-]{3,14})\s+)?(.{3,90}?)\s+(?:USD|\$|US\$)?\s*([0-9]+(?:[.,][0-9]{1,2})?)\s*(?:USD|\$)?(?:\s+(?:stock|cant|qty|disp)?[:.]?\s*([0-9]{1,6}))?$/i);
    if (m) {
      const possibleSku = m[1] && /[0-9]/.test(m[1]) ? m[1] : "";
      const rawName = (possibleSku ? m[2] : (m[1] ? m[1] + " " + m[2] : m[2])).replace(/[\.\-–—]+$/g, "").trim();
      const price = parseNumericPrice(m[3]);
      const qty = m[4] ? parseInt(m[4], 10) : 10;
      if (rawName.length >= 3 && !/^[0-9\s.,/-]+$/.test(rawName) && Number.isFinite(price) && price > 0 && price < 1000000) {
        items.push({
          sku: possibleSku,
          name: rawName,
          price,
          quantity: Number.isFinite(qty) ? qty : 10,
          activeIngredient: "GENERAL",
          presentation: "Unidad",
          laboratory: "Catálogo PDF"
        });
      }
    }
  }
  return items;
}

async function parsePdfBuffer(buffer) {
  let pdfParse;
  try {
    pdfParse = require("pdf-parse");
  } catch (err) {
    throw new Error("Dependencia pdf-parse no instalada aún. Ejecuta npm install.");
  }
  const parsed = await pdfParse(buffer);
  const text = (parsed && parsed.text) || "";
  const heuristic = parsePdfLinesHeuristic(text);
  if (heuristic.length >= 2 || !OPENROUTER_API_KEY || text.trim().length < 20) {
    return heuristic;
  }

  // Fallback inteligente con IA si el PDF tiene formato complejo
  const aiRes = await safeJsonFetch(OPENROUTER_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "X-Title": "SINKROO-PDF-Parser"
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      temperature: 0,
      max_tokens: 1800,
      messages: [
        {
          role: "system",
          content:
            'Extrae los productos del texto de un catálogo/inventario PDF y devuelve SOLO un JSON array válido con objetos {"sku":"","name":"","price":0,"quantity":10,"category":"GENERAL","presentation":"Unidad","brand":""}. Sin markdown ni texto extra.'
        },
        { role: "user", content: text.slice(0, 6000) }
      ]
    })
  });
  try {
    const raw =
      aiRes.ok &&
      aiRes.data &&
      aiRes.data.choices &&
      aiRes.data.choices[0] &&
      aiRes.data.choices[0].message &&
      aiRes.data.choices[0].message.content;
    if (raw) {
      const jsonMatch = raw.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const arr = JSON.parse(jsonMatch[0]);
        if (Array.isArray(arr)) {
          const mapped = arr.map(mapObjectRowToProduct).filter(Boolean);
          if (mapped.length > 0) return mapped;
        }
      }
    }
  } catch {
    // retorna heurística si el JSON de IA falla
  }
  return heuristic;
}

function parseCsvInventory(csvText) {
  const lines = String(csvText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const delimiter = lines[0].includes(";") ? ";" : ",";
  const firstCols = lines[0].toLowerCase();
  const hasHeader = firstCols.includes("sku") || firstCols.includes("nombre") || firstCols.includes("name") || firstCols.includes("precio");
  if (hasHeader) {
    const headers = lines[0].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ""));
    const mapped = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ""));
      const obj = {};
      for (let j = 0; j < headers.length; j++) obj[headers[j]] = cols[j] || "";
      const prod = mapObjectRowToProduct(obj);
      if (prod) mapped.push(prod);
    }
    if (mapped.length > 0) return mapped;
  }
  const items = [];
  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const cols = lines[i].split(delimiter).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cols.length < 3) continue;
    items.push({
      sku: cols[0],
      name: cols[1],
      price: parseNumericPrice(cols[2]),
      quantity: parseInt(cols[3] || "1", 10),
      activeIngredient: cols[4] || "GENERAL",
      presentation: cols[5] || "Unidad",
      laboratory: cols[6] || "Catálogo Cliente"
    });
  }
  return items;
}

app.get("/api/inventory", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.id, p.sku, p.name, p.description, p.active_ingredient, p.laboratory,
              p.presentation, p.origin, p.base_price, p.is_active,
              COALESCE(SUM(s.quantity), 0)::int AS quantity
       FROM products p LEFT JOIN stocks s ON s.product_id = p.id
       WHERE p.tenant_id = $1 AND p.is_active = true
       GROUP BY p.id ORDER BY p.updated_at DESC LIMIT 300`,
      [req.client.tenant_id]
    );
    recordUsage(req.client.tenant_id, "API_CALL", "/api/inventory", 0, 0);
    res.json({
      success: true,
      items: result.rows.map((r) => ({
        id: r.id, sku: r.sku, name: r.name, description: r.description || "",
        activeIngredient: r.active_ingredient, laboratory: r.laboratory,
        presentation: r.presentation, origin: r.origin,
        price: Number(r.base_price), quantity: Number(r.quantity)
      }))
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/inventory", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const count = await upsertProductsForTenant(req.client.tenant_id, [req.body]);
    if (!count) return res.status(400).json({ success: false, error: "Indica al menos nombre y precio mayor a 0." });
    recordUsage(req.client.tenant_id, "API_CALL", "/api/inventory", 0, 0);
    res.status(201).json({ success: true, imported: count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post(["/api/inventory/bulk", "/api/v1/stock/import"], requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { items, csvText, rawText } = req.body || {};
    let parsed = Array.isArray(items) ? items.map((it) => mapObjectRowToProduct(it) || it) : [];
    if (!parsed.length && (csvText || rawText)) parsed = parseCsvInventory(csvText || rawText);
    if (!parsed.length) {
      return res.status(400).json({ success: false, error: "Formato esperado: sku,nombre,precio,stock,categoria,presentacion" });
    }
    const imported = await upsertProductsForTenant(req.client.tenant_id, parsed);
    recordUsage(req.client.tenant_id, "API_CALL", req.path, 0, 0);
    res.status(201).json({ success: true, imported, message: `${imported} productos guardados en Neon y asimilados por el Bot.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Carga directa de inventario desde Excel (.xlsx / .xls), PDF (.pdf), CSV o JSON
app.post("/api/inventory/upload-file", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { filename = "", fileBase64 = "" } = req.body || {};
    if (!fileBase64) {
      return res.status(400).json({ success: false, error: "No se recibió el archivo para procesar." });
    }
    const cleanB64 = String(fileBase64).includes(",") ? String(fileBase64).split(",").pop() : String(fileBase64);
    const buffer = Buffer.from(cleanB64, "base64");
    const lowerName = String(filename).toLowerCase();

    let parsed = [];
    let format = "FILE";

    if (lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls")) {
      format = "EXCEL";
      parsed = parseExcelBuffer(buffer);
    } else if (lowerName.endsWith(".pdf")) {
      format = "PDF";
      parsed = await parsePdfBuffer(buffer);
    } else if (lowerName.endsWith(".json")) {
      format = "JSON";
      const obj = JSON.parse(buffer.toString("utf8"));
      const arr = Array.isArray(obj) ? obj : obj.items || [];
      parsed = arr.map((it) => mapObjectRowToProduct(it) || it).filter(Boolean);
    } else {
      format = "CSV";
      parsed = parseCsvInventory(buffer.toString("utf8"));
    }

    if (!parsed.length) {
      return res.status(400).json({
        success: false,
        error:
          format === "PDF"
            ? "No se detectaron productos con precio en el PDF. Asegúrate de que el PDF tenga texto seleccionable (nombre y precio)."
            : "No se encontraron filas válidas con nombre y precio en el archivo."
      });
    }

    const imported = await upsertProductsForTenant(req.client.tenant_id, parsed);
    recordUsage(req.client.tenant_id, "API_CALL", "/api/inventory/upload-file", 0, 0);
    res.status(201).json({
      success: true,
      format,
      imported,
      message: `${imported} productos importados desde ${format} y asimilados por tu Bot.`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "Error procesando archivo: " + err.message });
  }
});

// Descarga de plantilla Excel (.xlsx) lista para llenar
app.get("/api/inventory/template.xlsx", (_req, res) => {
  try {
    const XLSX = require("xlsx");
    const rows = [
      { sku: "PRO-001", nombre: "Acetaminofen 500mg", precio: 2.5, stock: 45, categoria: "ANALGESICO", presentacion: "Caja x 10 tabletas", marca: "Genfar" },
      { sku: "PRO-002", nombre: "Vitamina C 1000mg", precio: 6.8, stock: 30, categoria: "VITAMINAS", presentacion: "Frasco x 30 tabletas", marca: "Now" },
      { sku: "PRO-003", nombre: "Termometro Digital Infrarrojo", precio: 18.0, stock: 12, categoria: "EQUIPOS", presentacion: "Unidad", marca: "Omron" }
    ];
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Inventario");
    const outBuf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="plantilla-inventario-sinkroo.xlsx"');
    res.send(outBuf);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete("/api/inventory/:productId", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    await pool.query(`UPDATE products SET is_active = false, updated_at = NOW() WHERE id = $1 AND tenant_id = $2`, [
      req.params.productId, req.client.tenant_id
    ]);
    invalidateTenantInventoryCache(req.client.tenant_id);
    recordUsage(req.client.tenant_id, "API_CALL", "/api/inventory/delete", 0, 0);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 4. CONTROL DEL BOT EMBEBIDO (100% INDEPENDIENTE — SIN LINK EXTERNO)
// ============================================================================
app.get(["/api/bot/status", "/api/v1/bot/status"], requireAuth, async (req, res) => {
  const wa = whatsappBot.getState();
  res.json({
    success: true,
    data: {
      botEnabled: Boolean(req.client.bot_enabled),
      engineActive: wa.active,
      standalone: true,
      waStatus: wa.status,
      qrBase64: wa.qrBase64,
      lastError: wa.lastError,
      botName: req.client.bot_name || process.env.BOT_NAME || "Max",
      whatsappPhone: wa.connectedPhone || req.client.whatsapp_phone || process.env.WHATSAPP_BOT_NUMBER || "+584166214410",
      businessHours: req.client.business_hours,
      deliveryInfo: req.client.delivery_info
    }
  });
});

app.get("/api/v1/bot/qr", requireAuth, (_req, res) => {
  const wa = whatsappBot.getState();
  res.json({ success: true, data: { status: wa.status, qrBase64: wa.qrBase64 } });
});

app.post(["/api/bot/toggle", "/api/v1/bot/toggle"], requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const requested = req.body && typeof req.body.active === "boolean" ? req.body.active : !req.client.bot_enabled;
    const updated = await pool.query(
      `UPDATE web_clients SET bot_enabled = $1, updated_at = NOW() WHERE id = $2 RETURNING bot_enabled`,
      [requested, req.client.id]
    );
    await pool.query(`UPDATE tenants SET whatsapp_enabled = $1, updated_at = NOW() WHERE id = $2`, [
      requested, req.client.tenant_id
    ]);
    whatsappBot.setActive(requested);
    recordUsage(req.client.tenant_id, "API_CALL", req.path, 0, 0);
    res.json({ success: true, botEnabled: updated.rows[0].bot_enabled, standaloneSynced: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post(["/api/bot/restart", "/api/v1/bot/restart"], requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const wa = await whatsappBot.restart();
    recordUsage(req.client.tenant_id, "API_CALL", req.path, 0, 0);
    res.json({ success: true, data: wa });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post(["/api/bot/pairing-code", "/api/v1/bot/pairing-code"], requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const phone = (req.body && req.body.phone) || req.client.whatsapp_phone || "";
    const data = await whatsappBot.requestPairingCode(phone);
    recordUsage(req.client.tenant_id, "API_CALL", req.path, 0, 0);
    res.json({ success: true, data });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.put("/api/bot/settings", requireAuth, async (req, res) => {
  try {
    const { botName, businessName, whatsappPhone, businessHours, deliveryInfo, businessType } = req.body || {};
    const updated = await pool.query(
      `UPDATE web_clients
       SET bot_name = COALESCE($1, bot_name),
           business_name = COALESCE($2, business_name),
           whatsapp_phone = COALESCE($3, whatsapp_phone),
           business_hours = COALESCE($4, business_hours),
           delivery_info = COALESCE($5, delivery_info),
           business_type = COALESCE($6, business_type),
           updated_at = NOW()
       WHERE id = $7 RETURNING *`,
      [
        botName ? String(botName).trim() : null,
        businessName ? String(businessName).trim() : null,
        whatsappPhone ? String(whatsappPhone).trim() : null,
        businessHours ? String(businessHours).trim() : null,
        deliveryInfo ? String(deliveryInfo).trim() : null,
        businessType ? String(businessType).toUpperCase() : null,
        req.client.id
      ]
    );
    await pool.query(`UPDATE tenants SET name = $1, whatsapp_phone = $2, updated_at = NOW() WHERE id = $3`, [
      updated.rows[0].business_name, updated.rows[0].whatsapp_phone, req.client.tenant_id
    ]);
    recordUsage(req.client.tenant_id, "API_CALL", "/api/bot/settings", 0, 0);
    res.json({ success: true, client: sanitizeClient(updated.rows[0]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Chat interno del Dashboard
app.post("/api/bot/chat", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const message = String((req.body && req.body.message) || "").trim();
    if (!message) return res.status(400).json({ success: false, error: "Escribe un mensaje." });
    const out = await generateInventoryBotReply(req.client, message, "/api/bot/chat");
    const refreshed = await pool.query(`SELECT messages_used, message_limit, role FROM web_clients WHERE id = $1 LIMIT 1`, [req.client.id]);
    const r = refreshed.rows[0] || {};
    res.json({
      success: true,
      reply: out.reply,
      source: out.source,
      blocked: Boolean(out.blocked),
      code: out.code || null,
      usage: {
        messagesUsed: Number(r.messages_used || 0),
        messageLimit: r.role === "SUPERADMIN" ? 0 : Number(r.message_limit || 500)
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Envío manual de reporte semanal personalizado al correo del propio usuario
app.post("/api/account/send-weekly-report", requireAuth, async (req, res) => {
  try {
    const mailRes = await mailer.sendWeeklyUsageReportEmail(req.client);
    res.json({
      success: true,
      sent: mailRes.sent,
      smtpConfigured: mailer.isSmtpConfigured(),
      message: mailRes.sent
        ? `Reporte semanal enviado a ${req.client.email}.`
        : `Reporte generado para ${req.client.email} (configura SMTP_HOST/SMTP_USER/SMTP_PASS en Railway para envío por correo).`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// 5. API PÚBLICA SAAS (/api/v1/chatbot/*) — 100% EMBEBIDA EN ESTE SERVIDOR
// ============================================================================
app.post("/api/v1/chatbot/message", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const message = String((req.body && req.body.message) || "").trim();
    if (!message) return res.status(400).json({ success: false, error: { message: "message requerido" } });
    const out = await generateInventoryBotReply(req.client, message, "/api/v1/chatbot/message");
    const convId = (req.body && req.body.conversation_id) || uuidv4();
    const queryId = uuidv4();
    await pool
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'CHATBOT_QUERY', $3, $4::jsonb, NOW())`,
        [
          queryId, req.client.tenant_id, message.slice(0, 120),
          JSON.stringify({ conversation_id: convId, question: message, response: out.reply, source: out.source })
        ]
      )
      .catch(() => {});

    res.json({
      success: true,
      data: { response: out.reply, state: "ACTIVE", conversation_id: convId, query_id: queryId, source: out.source }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

app.get("/api/v1/chatbot/conversations", requireAuth, async (req, res) => {
  try {
    const logs = await pool.query(
      `SELECT id, description, metadata, created_at FROM operation_logs
       WHERE tenant_id = $1 AND operation = 'CHATBOT_QUERY'
       ORDER BY created_at DESC LIMIT 30`,
      [req.client.tenant_id]
    );
    res.json({
      success: true,
      data: logs.rows.map((r) => ({
        id: r.id,
        customer_name: req.client.business_name,
        title: r.description,
        state: "ACTIVE",
        updated_at: r.created_at
      }))
    });
  } catch (err) {
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

app.post("/api/v1/chatbot/rate/:queryId", requireAuth, async (req, res) => {
  try {
    const helpful = Boolean(req.body && req.body.helpful);
    await pool.query(
      `UPDATE operation_logs SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb WHERE id = $2 AND tenant_id = $3`,
      [JSON.stringify({ was_helpful: helpful }), req.params.queryId, req.client.tenant_id]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

app.post("/api/v1/chatbot/api-keys/generate", requireAuth, async (req, res) => {
  const { name, email, plan = "PRO", business_type = "RETAIL", whatsapp_phone } = req.body || {};
  if (!name || !email) return res.status(400).json({ success: false, error: { message: "name y email requeridos" } });

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const normEmail = String(email).trim().toLowerCase();
    const existing = await db.query(`SELECT * FROM web_clients WHERE email = $1 LIMIT 1`, [normEmail]);
    let row;
    if (existing.rows.length) {
      row = existing.rows[0];
    } else {
      row = await createAccountInDb(db, {
        fullName: name,
        businessName: name,
        businessType: business_type,
        email: normEmail,
        phone: whatsapp_phone || "",
        password: crypto.randomBytes(12).toString("hex"),
        planTier: String(plan).toUpperCase() === "LITE" ? "ESTANDAR" : "PRO",
        paymentStatus: "PAID"
      });
    }
    await db.query("COMMIT");
    res.status(201).json({
      success: true,
      data: {
        tenantId: row.tenant_id,
        name: row.business_name,
        email: row.email,
        businessType: row.business_type,
        plan: row.plan_tier,
        apiKey: row.api_key
      }
    });
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    res.status(500).json({ success: false, error: { message: err.message } });
  } finally {
    db.release();
  }
});

// ============================================================================
// 6. PANEL SUPERADMIN
// ============================================================================
app.get("/api/admin/overview", requireAuth, requireSuperadmin, async (_req, res) => {
  try {
    const [companiesRes, dailyRes, logsRes, globalBankRes] = await Promise.all([
      pool.query(`
        SELECT
          wc.id, wc.tenant_id, wc.full_name, wc.business_name, wc.business_type, wc.email,
          wc.phone, wc.role, wc.is_active, wc.plan_tier, wc.payment_status, wc.bot_enabled,
          wc.message_limit, wc.messages_used, wc.trial_ends_at,
          wc.api_key, wc.created_at,
          COALESCE(p_agg.product_count, 0)::int AS product_count,
          COALESCE(u_agg.api_calls, 0)::int AS api_calls,
          (COALESCE(u_agg.chatbot_msgs, 0) + COALESCE(o_agg.bot_queries, 0))::int AS chatbot_msgs,
          COALESCE(u_agg.bank_verifies, 0)::int AS bank_verifies,
          COALESCE(u_agg.tokens_used, 0)::int AS tokens_used
        FROM web_clients wc
        LEFT JOIN (
          SELECT tenant_id, COUNT(*)::int AS product_count FROM products WHERE is_active = true GROUP BY tenant_id
        ) p_agg ON p_agg.tenant_id = wc.tenant_id
        LEFT JOIN (
          SELECT tenant_id,
            COUNT(*) FILTER (WHERE metric_type = 'API_CALL')::int AS api_calls,
            COUNT(*) FILTER (WHERE metric_type = 'CHATBOT_MSG')::int AS chatbot_msgs,
            COUNT(*) FILTER (WHERE metric_type = 'BANK_VERIFY')::int AS bank_verifies,
            COALESCE(SUM(tokens_used), 0)::int AS tokens_used
          FROM usage_metrics GROUP BY tenant_id
        ) u_agg ON u_agg.tenant_id = wc.tenant_id
        LEFT JOIN (
          SELECT tenant_id, COUNT(*)::int AS bot_queries FROM operation_logs WHERE operation = 'CHATBOT_QUERY' GROUP BY tenant_id
        ) o_agg ON o_agg.tenant_id = wc.tenant_id
        ORDER BY (COALESCE(u_agg.api_calls, 0) + COALESCE(u_agg.chatbot_msgs, 0) + COALESCE(o_agg.bot_queries, 0)) DESC, wc.created_at DESC
      `),
      pool.query(`
        SELECT
          TO_CHAR(d.day, 'DD/MM') AS label,
          COALESCE(COUNT(um.id) FILTER (WHERE um.metric_type = 'API_CALL'), 0)::int AS api_calls,
          COALESCE(COUNT(um.id) FILTER (WHERE um.metric_type = 'CHATBOT_MSG'), 0)::int AS chatbot_msgs
        FROM generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day') AS d(day)
        LEFT JOIN usage_metrics um ON DATE(um.created_at) = DATE(d.day)
        GROUP BY d.day ORDER BY d.day ASC
      `),
      pool.query(`
        SELECT ol.id, ol.operation, ol.description, ol.created_at, t.name AS tenant_name
        FROM operation_logs ol LEFT JOIN tenants t ON t.id = ol.tenant_id
        ORDER BY ol.created_at DESC LIMIT 25
      `),
      pool.query(`SELECT * FROM bank_integrations WHERE scope = 'GLOBAL' LIMIT 1`)
    ]);

    const companies = companiesRes.rows.map((r) => {
      const lock = computeAccountLockState(r);
      return {
        id: r.id, tenantId: r.tenant_id, fullName: r.full_name, businessName: r.business_name,
        businessType: r.business_type, email: r.email, phone: r.phone, role: r.role,
        isActive: r.is_active !== false, planTier: r.plan_tier, paymentStatus: r.payment_status,
        botEnabled: r.bot_enabled, apiKey: r.api_key, productCount: r.product_count,
        apiCalls: r.api_calls, chatbotMsgs: r.chatbot_msgs, bankVerifies: r.bank_verifies,
        tokensUsed: r.tokens_used, totalUsage: r.api_calls + r.chatbot_msgs + r.bank_verifies,
        messageLimit: lock.messageLimit, messagesUsed: lock.messagesUsed,
        messagesRemaining: lock.messagesRemaining, trialDaysLeft: lock.trialDaysLeft,
        trialExpired: lock.trialExpired, quotaExceeded: lock.quotaExceeded,
        createdAt: r.created_at
      };
    });

    const totals = companies.reduce(
      (acc, c) => {
        acc.totalUsers += 1;
        if (c.role === "SUPERADMIN") {
          acc.superadmins += 1;
        } else if (["ESTANDAR", "PRO", "GOLD"].includes(c.planTier)) {
          acc.plans[c.planTier] = (acc.plans[c.planTier] || 0) + 1;
        }
        if (c.botEnabled && c.isActive) acc.activeBots += 1;
        acc.totalApiCalls += c.apiCalls;
        acc.totalChatbotMsgs += c.chatbotMsgs;
        acc.totalProducts += c.productCount;
        return acc;
      },
      { totalUsers: 0, superadmins: 0, activeBots: 0, totalApiCalls: 0, totalChatbotMsgs: 0, totalProducts: 0, plans: { ESTANDAR: 0, PRO: 0, GOLD: 0 } }
    );

    res.json({
      success: true, totals, companies,
      dailyTrend: dailyRes.rows, recentLogs: logsRes.rows,
      globalBank: sanitizeBankConfig(globalBankRes.rows[0] || null),
      bankProviders: BANK_PROVIDERS
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/admin/users", requireAuth, requireSuperadmin, async (req, res) => {
  const {
    fullName, businessName, businessType = "RETAIL", email, phone = "",
    password, confirmPassword, role = "USER", planTier = "PRO", messageLimit = 1500, paymentStatus = "PAID"
  } = req.body || {};

  if (!fullName || !businessName || !email || !password) {
    return res.status(400).json({ success: false, error: "Completa nombre, empresa, correo y contraseña." });
  }
  if (String(password).length < 6) return res.status(400).json({ success: false, error: "Mínimo 6 caracteres." });
  if (typeof confirmPassword !== "undefined" && String(password) !== String(confirmPassword)) {
    return res.status(400).json({ success: false, error: "Las contraseñas no coinciden." });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const exists = await db.query(`SELECT id FROM web_clients WHERE email = $1 LIMIT 1`, [normalizedEmail]);
    if (exists.rows.length) {
      await db.query("ROLLBACK");
      return res.status(409).json({ success: false, error: "Ese correo ya está registrado." });
    }
    const row = await createAccountInDb(db, {
      fullName, businessName, businessType, email: normalizedEmail, phone, password, role, planTier, messageLimit, paymentStatus
    });
    await db
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'ADMIN_USER_CREATED', $3, $4::jsonb, NOW())`,
        [uuidv4(), req.client.tenant_id, `Superadmin creó ${row.role}: ${row.email}`, JSON.stringify({ role: row.role, planTier: row.plan_tier })]
      )
      .catch(() => {});
    await db.query("COMMIT");
    res.status(201).json({ success: true, user: sanitizeClient(row) });
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    res.status(500).json({ success: false, error: err.message });
  } finally {
    db.release();
  }
});

app.patch("/api/admin/users/:id", requireAuth, requireSuperadmin, async (req, res) => {
  try {
    const targetId = req.params.id;
    const { role, isActive, planTier, paymentStatus, botEnabled, newPassword, messageLimit, resetUsage, extendTrialDays } = req.body || {};
    const targetRes = await pool.query(`SELECT * FROM web_clients WHERE id = $1 LIMIT 1`, [targetId]);
    if (!targetRes.rows.length) return res.status(404).json({ success: false, error: "Usuario no encontrado." });
    const target = targetRes.rows[0];

    if (target.id === req.client.id && isActive === false) return res.status(400).json({ success: false, error: "No puedes suspender tu propia cuenta." });
    if (target.id === req.client.id && role && role !== "SUPERADMIN") return res.status(400).json({ success: false, error: "No puedes quitarte el rol Superadmin." });

    const nextRole = role ? (String(role).toUpperCase() === "SUPERADMIN" ? "SUPERADMIN" : "USER") : target.role;
    const nextActive = typeof isActive === "boolean" ? isActive : target.is_active;
    let nextPlan;
    if (nextRole === "SUPERADMIN") {
      nextPlan = "ADMIN";
    } else if (planTier && ["ESTANDAR", "PRO", "GOLD"].includes(String(planTier).toUpperCase())) {
      nextPlan = String(planTier).toUpperCase();
    } else {
      nextPlan = ["ESTANDAR", "PRO", "GOLD"].includes(target.plan_tier) ? target.plan_tier : "ESTANDAR";
    }
    const nextPay = nextRole === "SUPERADMIN" ? "ADMIN" : paymentStatus ? String(paymentStatus).toUpperCase() : target.payment_status;
    const nextLimit =
      nextRole === "SUPERADMIN"
        ? 0
        : typeof messageLimit !== "undefined"
          ? sanitizeMessageLimit(messageLimit, nextRole)
          : target.message_limit || 500;
    const nextUsed = resetUsage ? 0 : target.messages_used || 0;
    const nextQuotaAlert = resetUsage ? null : target.quota_alert_sent_at;
    let nextTrialEnds = target.trial_ends_at;
    if (nextRole === "SUPERADMIN" || nextPay === "PAID") {
      nextTrialEnds = null;
    } else if (Number(extendTrialDays) > 0) {
      nextTrialEnds = new Date(Date.now() + Number(extendTrialDays) * 24 * 3600 * 1000).toISOString();
    }
    const nextBot = typeof botEnabled === "boolean" ? botEnabled : target.bot_enabled;
    const nextPassHash = newPassword && String(newPassword).length >= 6 ? await hashPassword(String(newPassword)) : target.password_hash;

    const updated = await pool.query(
      `UPDATE web_clients
       SET role = $1, is_active = $2, plan_tier = $3, payment_status = $4,
           message_limit = $5, messages_used = $6, quota_alert_sent_at = $7, trial_ends_at = $8,
           bot_enabled = $9, password_hash = $10, updated_at = NOW()
       WHERE id = $11 RETURNING *`,
      [nextRole, nextActive, nextPlan, nextPay, nextLimit, nextUsed, nextQuotaAlert, nextTrialEnds, nextBot, nextPassHash, targetId]
    );
    await pool.query(`UPDATE tenants SET plan = $1::"PlanType", whatsapp_enabled = $2, updated_at = NOW() WHERE id = $3`, [
      nextPlan === "ESTANDAR" ? "LITE" : "PRO", nextBot, target.tenant_id
    ]);
    res.json({ success: true, user: sanitizeClient(updated.rows[0]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/admin/users/:id/rotate-key", requireAuth, requireSuperadmin, async (req, res) => {
  try {
    const targetRes = await pool.query(`SELECT * FROM web_clients WHERE id = $1 LIMIT 1`, [req.params.id]);
    if (!targetRes.rows.length) return res.status(404).json({ success: false, error: "Usuario no encontrado." });
    const target = targetRes.rows[0];
    const newSecret = crypto.randomBytes(32).toString("hex");
    const newKey = generateTenantApiKey(target.tenant_id, newSecret);
    await pool.query(`UPDATE tenants SET webhook_secret = $1, updated_at = NOW() WHERE id = $2`, [newSecret, target.tenant_id]);
    const updated = await pool.query(`UPDATE web_clients SET api_key = $1, updated_at = NOW() WHERE id = $2 RETURNING *`, [newKey, target.id]);
    res.json({ success: true, user: sanitizeClient(updated.rows[0]) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete("/api/admin/users/:id", requireAuth, requireSuperadmin, async (req, res) => {
  try {
    if (req.params.id === req.client.id) return res.status(400).json({ success: false, error: "No puedes eliminar tu propia cuenta." });
    const target = await pool.query(`SELECT tenant_id, email FROM web_clients WHERE id = $1 LIMIT 1`, [req.params.id]);
    if (!target.rows.length) return res.status(404).json({ success: false, error: "Usuario no encontrado." });
    await pool.query(`DELETE FROM tenants WHERE id = $1`, [target.rows[0].tenant_id]);
    res.json({ success: true, deletedEmail: target.rows[0].email });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/admin/send-weekly-reports", requireAuth, requireSuperadmin, async (req, res) => {
  try {
    const forceAll = Boolean(req.body && req.body.forceAll);
    const summary = await runWeeklyReportsBatch(forceAll);
    res.json({ success: true, smtpConfigured: mailer.isSmtpConfigured(), summary });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put("/api/admin/bank-global", requireAuth, requireSuperadmin, async (req, res) => {
  try {
    const savedRow = await upsertBankConfigRow("GLOBAL", null, req.body || {});
    res.json({ success: true, config: sanitizeBankConfig(savedRow, null) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Afiliación directa de API Bancaria + BNC Push V2.0 + Validador WhatsApp a un negocio específico (Superadmin)
app.get("/api/admin/tenants/:tenantId/bank", requireAuth, requireSuperadmin, async (req, res) => {
  try {
    const tenantId = req.params.tenantId;
    const bankRes = await pool.query(`SELECT * FROM bank_integrations WHERE tenant_id = $1 LIMIT 1`, [tenantId]);
    const bizRes = await pool.query(`SELECT id, tenant_id, business_name, email, phone FROM web_clients WHERE tenant_id = $1 LIMIT 1`, [tenantId]);
    res.json({
      success: true,
      business: bizRes.rows[0] || null,
      config: sanitizeBankConfig(bankRes.rows[0] || null, tenantId)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.put("/api/admin/tenants/:tenantId/bank", requireAuth, requireSuperadmin, async (req, res) => {
  try {
    const tenantId = req.params.tenantId;
    const savedRow = await upsertBankConfigRow("TENANT", tenantId, req.body || {});
    await pool
      .query(
        `INSERT INTO operation_logs (id, tenant_id, operation, description, metadata, created_at)
         VALUES ($1, $2, 'ADMIN_AFFILIATE_BANK', $3, $4::jsonb, NOW())`,
        [
          uuidv4(),
          tenantId,
          `Superadmin afilió API bancaria (${savedRow.provider} · ${savedRow.verification_mode}) + WhatsApp Caja`,
          JSON.stringify({
            provider: savedRow.provider,
            mode: savedRow.verification_mode,
            ownerWhatsappPhones: savedRow.owner_whatsapp_phones,
            whatsappOnlyMode: savedRow.whatsapp_only_mode
          })
        ]
      )
      .catch(() => {});
    res.json({
      success: true,
      config: sanitizeBankConfig(savedRow, tenantId),
      message: "API Bancaria y Validador WhatsApp afiliados correctamente al negocio."
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================================
// SERVIR FRONTEND ESTÁTICO (BLOQUEANDO ARCHIVOS SENSIBLES)
// ============================================================================
const STATIC_ROOT = path.resolve(__dirname, "..");

app.use((req, res, next) => {
  const lower = req.path.toLowerCase();
  if (
    lower.startsWith("/.env") ||
    lower.startsWith("/server") ||
    lower.startsWith("/db") ||
    lower.startsWith("/node_modules") ||
    lower.startsWith("/.wwebjs") ||
    lower.includes("package.json") ||
    lower.includes("package-lock.json") ||
    lower.includes("dockerfile")
  ) {
    return res.status(403).send("Forbidden");
  }
  next();
});

app.use(express.static(STATIC_ROOT));

// ============================================================================
// ARRANQUE RESILIENTE (NUNCA ENTRA EN CRASH-LOOP NI PRODUCE 502 EN RAILWAY)
// ============================================================================
app.listen(PORT, "0.0.0.0", () => {
  console.log(`[Server] Ckekea Standalone escuchando en http://0.0.0.0:${PORT} (env.PORT=${process.env.PORT || "default:3000"})`);

  // Pre-cargar tasa oficial BCV desde Cotizave en segundo plano
  getLiveBcvRate(false).catch(() => {});

  ensureSchemaAndSeed()
    .then(() => {
      // Programador automático de reportes semanales personalizados por correo (revisa cada hora)
      setInterval(() => {
        runWeeklyReportsBatch(false).catch((err) => console.warn("[WeeklyReport]", err.message));
      }, 3600000);

      // Esperar 5s para que Railway valide el healthcheck HTTP antes de iniciar Baileys
      if (process.env.WHATSAPP_ENABLED !== "false") {
        setTimeout(() => {
          whatsappBot.initialize().catch((err) => {
            console.warn("[WhatsAppBot] Inicio diferido:", err.message);
          });
        }, 5000);
      }
    })
    .catch((err) => {
      dbReady = false;
      dbLastError = err.message;
      console.error("[DB] Error conectando a Neon (el servidor web sigue activo):", err.message);
    });
});
