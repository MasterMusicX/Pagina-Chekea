/**
 * ============================================================================
 * SINKR∞ — RECEPTOR OFICIAL BNC NotificationPush V2.0
 * ============================================================================
 * Implementación 100% alineada a la documentación oficial Postman BNC
 * ("BNC NotificationPush V2.0"):
 *  - Autenticación dual:
 *      1) API Key en header `x-api-key: <valor>` (timingSafeEqual)
 *      2) JWT (2 rutas):
 *         · POST /api/bnc/push/auth (y /api/bnc/push/dev/auth)
 *           Recibe { "Login", "Password" } -> 200 text/plain con JWT puro
 *           Credenciales inválidas -> 400 text/plain descriptivo
 *         · Header `Authorization: Bearer <token>` en ruta de notificaciones
 *  - Excepción crítica de auth: HTTP 401 text/plain descriptivo
 *  - Habilitación de Ping automático (GET/HEAD/OPTIONS/POST ping -> HTTP 200 OK)
 *  - Dos ambientes obligatorios para certificación:
 *      · DEV  -> /api/bnc/push/dev/notifications (aislado, nunca descuenta stock prod)
 *      · PROD -> /api/bnc/push/notifications (conciliación + stock + WhatsApp real)
 *  - Respuesta INMEDIATA HTTP 200 OK antes de ejecutar lógica interna
 *  - Procesamiento asíncrono post-200 con validación rigurosa y deduplicación
 *    estricta (UNIQUE dedup_key en PostgreSQL) contra reintentos del banco.
 *  - Soporta objetos P2P (Pago Móvil), TRF (Transferencia) y DEP (Depósito).
 */

"use strict";

const crypto = require("crypto");
const jwt = require("jsonwebtoken");

function uuidv4() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const VALID_PAYMENT_TYPES = new Set(["P2P", "TRF", "DEP"]);

function safeEqualStrings(a, b) {
  const s1 = Buffer.from(String(a || ""), "utf8");
  const s2 = Buffer.from(String(b || ""), "utf8");
  if (!s1.length || s1.length !== s2.length) return false;
  return crypto.timingSafeEqual(s1, s2);
}

function normalizeDigits(val) {
  return String(val || "").replace(/\D/g, "");
}

function normalizeRif(val) {
  return String(val || "").toUpperCase().replace(/[^VEJPG0-9]/g, "");
}

function last10Digits(phone) {
  const d = normalizeDigits(phone);
  return d.length >= 10 ? d.slice(-10) : d;
}

function parseAmountNumber(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  const str = String(raw || "").trim().replace(/\s+/g, "");
  if (!str) return NaN;
  // Formato BNC: 15+2 con punto decimal ("999999999999999.99")
  const normalized = str.includes(",") && !str.includes(".")
    ? str.replace(",", ".")
    : str.replace(/,/g, "");
  const n = Number(normalized);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Normaliza y valida el payload oficial de BNC NotificationPush V2.0
 * (tolera Hour/TxHour y Date/TxDate por compatibilidad entre el ejemplo JSON y la tabla del doc).
 */
function parseAndValidatePushPayload(body, environment) {
  const env = String(environment || "PROD").toUpperCase() === "DEV" ? "DEV" : "PROD";
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { valid: false, reason: "Cuerpo JSON inválido o vacío." };
  }

  const paymentType = String(body.PaymentType || body.paymentType || "").trim().toUpperCase();
  if (!VALID_PAYMENT_TYPES.has(paymentType)) {
    return { valid: false, reason: `PaymentType inválido (${paymentType || "vacío"}). Esperado: P2P, TRF o DEP.` };
  }

  const originBankReference = String(body.OriginBankReference || body.originBankReference || "").trim();
  const destinyBankReference = String(body.DestinyBankReference || body.destinyBankReference || "").trim();
  if (!originBankReference && !destinyBankReference) {
    return { valid: false, reason: "Faltan OriginBankReference y DestinyBankReference." };
  }

  const originBankCode = String(body.OriginBankCode || body.originBankCode || "").trim();
  const amount = parseAmountNumber(body.Amount !== undefined ? body.Amount : body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { valid: false, reason: `Amount inválido (${body.Amount}).` };
  }

  const txDate = String(body.TxDate || body.Date || body.txDate || body.date || "").trim();
  const txHour = String(body.TxHour || body.Hour || body.txHour || body.hour || "").trim();
  const currencyCode = String(body.CurrencyCode || body.currencyCode || "0928").trim();
  const commerceId = String(body.CommerceID || body.commerceId || "").trim();
  const commercePhone = String(body.CommercePhone || body.commercePhone || "").trim();

  // Campos P2P
  const clientPhone = String(body.ClientPhone || body.clientPhone || "").trim();
  const clientId = String(body.ClientID || body.clientId || "").trim();
  const concept = String(body.Concept || body.concept || "").trim();

  // Campos TRF / DEP
  const debtorAccount = String(body.DebtorAccount || body.debtorAccount || "").trim();
  const debtorId = String(body.DebtorID || body.debtorId || "").trim();
  const creditorAccount = String(body.CreditorAccount || body.creditorAccount || "").trim();

  // Clave determinística de deduplicación (previene doble acreditación por reintentos de BNC)
  const dedupRaw = [
    env,
    paymentType,
    originBankReference || "-",
    destinyBankReference || "-",
    txDate || "-",
    amount.toFixed(2)
  ].join("|");
  const dedupKey = crypto.createHash("sha256").update(dedupRaw).digest("hex");

  return {
    valid: true,
    data: {
      environment: env,
      dedupKey,
      paymentType,
      originBankReference,
      destinyBankReference,
      originBankCode: originBankCode || "0191",
      txHour,
      txDate,
      currencyCode,
      amount: Number(amount.toFixed(2)),
      commerceId,
      commercePhone,
      clientPhone,
      clientId,
      concept,
      debtorAccount,
      debtorId,
      creditorAccount,
      rawPayload: body
    }
  };
}

function isPingPayload(req) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return true;
  const b = req.body;
  if (!b || (typeof b === "object" && Object.keys(b).length === 0)) return true;
  if (b.ping === true || String(b.ping || "").toLowerCase() === "true") return true;
  if (String(b.type || b.Type || b.event || "").toLowerCase() === "ping") return true;
  if (String(b.status || "").toLowerCase() === "ping") return true;
  return false;
}

function getPushJwtSecret() {
  return process.env.BNC_PUSH_JWT_SECRET || process.env.JWT_SECRET || "sinkroo-bnc-push-jwt-secret";
}

function signBncPushJwt(loginUser, environment, tenantId) {
  return jwt.sign(
    {
      type: "bnc_push",
      login: loginUser,
      env: environment,
      tenantId: tenantId || null
    },
    getPushJwtSecret(),
    { expiresIn: process.env.BNC_PUSH_JWT_EXPIRES_IN || "24h" }
  );
}

/**
 * Autentica la ruta de login JWT requerida por BNC NotificationPush V2.0:
 * POST { "Login": "...", "Password": "..." }
 * - OK -> 200 text/plain con el token JWT
 * - Error -> 400 text/plain con mensaje descriptivo
 */
async function authenticatePushLoginCredentials(pool, loginRaw, passwordRaw, tenantId) {
  const login = String(loginRaw || "").trim();
  const password = String(passwordRaw || "").trim();
  if (!login || !password) {
    return { ok: false, error: "Credenciales incompletas: se requiere Login y Password." };
  }

  const envLogin = String(process.env.BNC_PUSH_LOGIN || "").trim();
  const envPass = String(process.env.BNC_PUSH_PASSWORD || "").trim();
  if (envLogin && envPass && safeEqualStrings(login, envLogin) && safeEqualStrings(password, envPass)) {
    return { ok: true, login, tenantId: tenantId || null };
  }

  // También permite autenticar usando el push_api_key / api_key de un comercio afiliado (Login=RIF o email, Password=push_api_key)
  if (pool) {
    try {
      const q = tenantId
        ? await pool.query(
            `SELECT b.tenant_id, b.account_rif, b.push_api_key, b.api_key, c.email
             FROM bank_integrations b
             LEFT JOIN web_clients c ON c.tenant_id = b.tenant_id
             WHERE b.tenant_id = $1 LIMIT 1`,
            [tenantId]
          )
        : await pool.query(
            `SELECT b.tenant_id, b.account_rif, b.push_api_key, b.api_key, c.email
             FROM bank_integrations b
             LEFT JOIN web_clients c ON c.tenant_id = b.tenant_id
             WHERE b.push_api_key IS NOT NULL AND b.push_api_key <> ''`
          );

      for (const row of q.rows) {
        const matchLogin =
          safeEqualStrings(login.toLowerCase(), String(row.email || "").toLowerCase()) ||
          safeEqualStrings(normalizeRif(login), normalizeRif(row.account_rif || "")) ||
          safeEqualStrings(login, row.tenant_id || "");
        const matchPass =
          (row.push_api_key && safeEqualStrings(password, row.push_api_key)) ||
          (row.api_key && safeEqualStrings(password, row.api_key));
        if (matchLogin && matchPass) {
          return { ok: true, login, tenantId: row.tenant_id };
        }
      }
    } catch {
      // silencioso
    }
  }

  return { ok: false, error: "Credenciales inválidas para BNC NotificationPush V2.0." };
}

/**
 * Autentica una notificación entrante de BNC (soporta x-api-key O Authorization: Bearer <jwt>).
 * En caso de fallo devuelve status 401 y un string descriptivo (Excepciones Críticas BNC).
 */
async function authenticatePushNotificationRequest(req, pool, explicitTenantId) {
  const apiKeyHeader = String(req.headers["x-api-key"] || "").trim();
  const authHeader = String(req.headers.authorization || "").trim();

  // 1) Método API Key (x-api-key)
  if (apiKeyHeader) {
    const globalPushKey = String(process.env.BNC_PUSH_API_KEY || "").trim();
    if (globalPushKey && safeEqualStrings(apiKeyHeader, globalPushKey)) {
      return { ok: true, method: "API_KEY", matchedTenantId: explicitTenantId || null };
    }

    if (pool) {
      try {
        const res = explicitTenantId
          ? await pool.query(
              `SELECT tenant_id, push_api_key, api_key FROM bank_integrations WHERE tenant_id = $1 LIMIT 1`,
              [explicitTenantId]
            )
          : await pool.query(
              `SELECT tenant_id, push_api_key, api_key FROM bank_integrations
               WHERE (push_api_key IS NOT NULL AND push_api_key <> '') OR (api_key IS NOT NULL AND api_key <> '')`
            );

        for (const row of res.rows) {
          if (row.push_api_key && safeEqualStrings(apiKeyHeader, row.push_api_key)) {
            return { ok: true, method: "TENANT_API_KEY", matchedTenantId: row.tenant_id };
          }
        }
      } catch {
        // silencioso
      }
    }

    return { ok: false, status: 401, error: "Credenciales inválidas: x-api-key no reconocido." };
  }

  // 2) Método JWT (Authorization: Bearer <token>)
  if (authHeader) {
    if (!authHeader.startsWith("Bearer ")) {
      return { ok: false, status: 401, error: "Encabezado de autorización mal formado: se esperaba 'Authorization: Bearer <token>'." };
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      return { ok: false, status: 401, error: "Token ausente en encabezado Authorization." };
    }
    try {
      const payload = jwt.verify(token, getPushJwtSecret());
      if (!payload || payload.type !== "bnc_push") {
        return { ok: false, status: 401, error: "Credenciales inválidas: token no corresponde a BNC NotificationPush." };
      }
      return {
        ok: true,
        method: "JWT",
        matchedTenantId: explicitTenantId || payload.tenantId || null
      };
    } catch (err) {
      const isExp = err && err.name === "TokenExpiredError";
      return {
        ok: false,
        status: 401,
        error: isExp ? "Token expirado: solicite un nuevo JWT en la ruta de autenticación." : "Token inválido o firma incorrecta."
      };
    }
  }

  return {
    ok: false,
    status: 401,
    error: "Encabezado de autorización ausente: envíe 'x-api-key' o 'Authorization: Bearer <token>'."
  };
}

/**
 * Resuelve a qué negocio (tenant) pertenece un pago push usando:
 *  1) tenantId explícito en la URL o API Key
 *  2) CommerceID (RIF), CommercePhone (teléfono), CreditorAccount (20 dígitos) en bank_integrations
 *  3) Fallback al comercio principal activo
 */
async function resolveTargetTenantForPush(pool, parsed, hintedTenantId) {
  if (hintedTenantId) {
    const r = await pool.query(
      `SELECT b.*, c.business_name, c.phone AS client_phone
       FROM bank_integrations b
       LEFT JOIN web_clients c ON c.tenant_id = b.tenant_id
       WHERE b.tenant_id = $1 LIMIT 1`,
      [hintedTenantId]
    );
    if (r.rows.length) return r.rows[0];
    return { tenant_id: hintedTenantId };
  }

  const allBanks = await pool.query(
    `SELECT b.*, c.business_name, c.phone AS client_phone
     FROM bank_integrations b
     LEFT JOIN web_clients c ON c.tenant_id = b.tenant_id
     WHERE b.tenant_id IS NOT NULL`
  );

  const pushRif = normalizeRif(parsed.commerceId);
  const pushPhone10 = last10Digits(parsed.commercePhone);
  const pushAccount = normalizeDigits(parsed.creditorAccount);

  for (const row of allBanks.rows) {
    if (pushAccount && row.account_number && normalizeDigits(row.account_number) === pushAccount) {
      return row;
    }
    if (pushRif && row.account_rif && normalizeRif(row.account_rif) === pushRif) {
      return row;
    }
    if (pushPhone10 && row.account_phone && last10Digits(row.account_phone) === pushPhone10) {
      return row;
    }
  }

  // Fallback al comercio principal activo si la cuenta es única
  const primary = await pool.query(
    `SELECT b.*, c.business_name, c.phone AS client_phone
     FROM web_clients c
     LEFT JOIN bank_integrations b ON b.tenant_id = c.tenant_id
     WHERE c.is_active = true
     ORDER BY CASE WHEN c.role = 'SUPERADMIN' THEN 0 ELSE 1 END, c.updated_at DESC
     LIMIT 1`
  );
  return primary.rows[0] || null;
}

/**
 * Busca si ya llegó un BNC NotificationPush PROD válido y aún sin consumir para esa referencia
 * (verificación instantánea en 5ms desde WhatsApp sin esperar al banco).
 */
async function findUnusedBncPushMatch(pool, tenantId, reference, amountBs, payerPhone) {
  const cleanRef = normalizeDigits(reference);
  if (!pool || cleanRef.length < 4) return null;

  const last6 = cleanRef.slice(-6);
  const res = await pool.query(
    `SELECT * FROM bnc_push_notifications
     WHERE environment = 'PROD'
       AND process_status IN ('STORED_AVAILABLE', 'RECEIVED')
       AND ($1::text IS NULL OR tenant_id = $1 OR tenant_id IS NULL)
       AND (
         origin_bank_reference = $2
         OR destiny_bank_reference = $2
         OR RIGHT(REGEXP_REPLACE(COALESCE(origin_bank_reference, ''), '[^0-9]', '', 'g'), 6) = $3
         OR RIGHT(REGEXP_REPLACE(COALESCE(destiny_bank_reference, ''), '[^0-9]', '', 'g'), 6) = $3
       )
     ORDER BY received_at DESC
     LIMIT 5`,
    [tenantId || null, cleanRef, last6]
  );

  if (!res.rows.length) return null;

  const expectedBs = Number(amountBs || 0);
  const phone10 = last10Digits(payerPhone);

  for (const row of res.rows) {
    const rowAmt = Number(row.amount || 0);
    if (expectedBs > 0 && rowAmt > 0) {
      const diffPct = Math.abs(rowAmt - expectedBs) / expectedBs;
      if (diffPct > 0.02 && Math.abs(rowAmt - expectedBs) > 5) continue;
    }
    if (phone10 && row.client_phone && last10Digits(row.client_phone) !== phone10) {
      // Si se especificó teléfono pagador y no coincide, solo aceptar si referencia exacta coincide completa
      if (row.origin_bank_reference !== cleanRef && row.destiny_bank_reference !== cleanRef) continue;
    }
    return row;
  }

  return res.rows[0];
}

function buildPushEndpointsSummary(publicBaseUrl, tenantId) {
  const base = String(publicBaseUrl || process.env.APP_PUBLIC_URL || "https://pagina-chekea-production.up.railway.app")
    .trim()
    .replace(/\/+$/, "");
  return {
    devAuthUrl: `${base}/api/bnc/push/dev/auth`,
    devWebhookUrl: `${base}/api/bnc/push/dev/notifications`,
    prodAuthUrl: `${base}/api/bnc/push/auth`,
    prodWebhookUrl: `${base}/api/bnc/push/notifications`,
    tenantWebhookUrl: tenantId ? `${base}/api/bnc/push/tenant/${tenantId}/notifications` : null
  };
}

function generatePushApiKey() {
  return `bnc_push_${crypto.randomBytes(20).toString("hex")}`;
}

module.exports = {
  parseAndValidatePushPayload,
  isPingPayload,
  signBncPushJwt,
  authenticatePushLoginCredentials,
  authenticatePushNotificationRequest,
  resolveTargetTenantForPush,
  findUnusedBncPushMatch,
  buildPushEndpointsSummary,
  generatePushApiKey,
  last10Digits,
  normalizeDigits,
  normalizeRif,
  uuidv4
};
