/**
 * ============================================================================
 * SINKR∞ — CLIENTE OFICIAL API BNC (BANCO NACIONAL DE CRÉDITO - 0191)
 * ============================================================================
 * Implementación fiel a ESolutions API Documentation v4.1 (Postman oficial BNC):
 *  - Derivación de clave e IV: PBKDF2-SHA1 (1000 iteraciones, 48 bytes) con
 *    salt oficial "Ivan Medvedev" [0x49,0x76,0x61,0x6e,0x20,0x4d,0x65,0x64,0x76,0x65,0x64,0x65,0x76]
 *  - Cifrado simétrico: AES-256-CBC sobre texto plano codificado en UTF-16LE -> Base64 (`Value`)
 *  - Integridad: SHA-256 hex del JSON sin cifrar (`Validation`)
 *  - Autenticación diaria: POST /api/Auth/LogOn (cifrado con MasterKey) -> WorkingKey
 *  - Auto-renovación transparente ante medianoche (UTC-4) o retorno `RWK` ("Refresh Working Key")
 *  - Endpoints soportados:
 *      · /api/Auth/LogOn
 *      · /api/Position/ValidateP2P (Pago Móvil con teléfono + banco + referencia + monto)
 *      · /api/Position/Validate (Validación por referencia + monto + fecha)
 *      · /api/Position/ValidateExistence (Validación sin referencia por teléfono + banco + monto)
 *      · /api/Position/Current & /api/Position/FullBalance (Saldos en vivo)
 *      · /api/Position/History (Movimientos últimos 3 días)
 *      · /api/Services/ExchangeRates & /api/Services/BCVRates (Tasa BCV USD/EUR)
 *      · /api/Services/Banks (Lista de bancos activos)
 *      · /api/MobPayment/SendC2P (Cobro C2P directo)
 *      · /api/MobPayment/GenerateP2PQr (Generación de QR Pago Móvil)
 */

"use strict";

const crypto = require("crypto");
const https = require("https");
const fetch = require("node-fetch");

// Salt oficial documentado en DataCypher de BNC ("Ivan Medvedev")
const BNC_SALT = Buffer.from([
  0x49, 0x76, 0x61, 0x6e, 0x20, 0x4d, 0x65, 0x64, 0x76, 0x65, 0x64, 0x65, 0x76
]);

const DEFAULT_BNC_BASE_URL = (process.env.BNC_API_URL || "https://servicios.bncenlinea.com:16500")
  .trim()
  .replace(/\/+$/, "");

// Agente HTTPS compatible con el puerto 16500 de calidad/producción de BNC
const bncHttpsAgent = new https.Agent({
  keepAlive: true,
  rejectUnauthorized: process.env.BNC_STRICT_TLS === "true"
});

// Caché en memoria de WorkingKeys activas por ClientGUID (vencen a medianoche hora Venezuela UTC-4)
const workingKeyCache = new Map(); // clientGUID -> { workingKey, dayKey, fetchedAt }

function getVenezuelaDateString() {
  // UTC-4 (Venezuela) en formato YYYY-MM-DD
  const veDate = new Date(Date.now() - 4 * 3600 * 1000);
  return veDate.toISOString().slice(0, 10);
}

function generateDailyUniqueReference() {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `SNK${ts}${rnd}`.slice(0, 28);
}

function normalizeBncBaseUrl(rawUrl) {
  let clean = String(rawUrl || DEFAULT_BNC_BASE_URL).trim().replace(/\/+$/, "");
  if (!clean) clean = DEFAULT_BNC_BASE_URL;
  // Si el usuario pegó la URL incluyendo /api o un endpoint específico, normalizar a origen base
  clean = clean.replace(/\/api(\/.*)?$/i, "");
  return clean;
}

function formatBncClientId(rawId) {
  const clean = String(rawId || "").toUpperCase().replace(/[^VEJPG0-9]/g, "");
  if (!clean) return "";
  if (/^[VEJPG]/.test(clean)) return clean;
  return `V${clean}`;
}

function formatBncPhone(rawPhone) {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("58") && digits.length >= 12) return digits.slice(0, 12);
  if (digits.startsWith("0") && digits.length === 11) return `58${digits.slice(1)}`;
  if (digits.length === 10) return `58${digits}`;
  return digits;
}

function parseBankCodeNumber(rawBank) {
  const digits = String(rawBank || "").replace(/\D/g, "");
  if (!digits) return 191;
  const n = parseInt(digits.slice(0, 4), 10);
  return Number.isFinite(n) && n > 0 ? n : 191;
}

// ============================================================================
// CLASE CRIPTOGRÁFICA OFICIAL BNC (`DataCypher` nativo en Node.js crypto)
// ============================================================================
class BncDataCypher {
  constructor(encryptionKey) {
    if (!encryptionKey) {
      throw new Error("Falta la llave de cifrado BNC (MasterKey o WorkingKey).");
    }
    const keyAndIv = crypto.pbkdf2Sync(String(encryptionKey), BNC_SALT, 1000, 48, "sha1");
    this.key = keyAndIv.slice(0, 32); // 32 bytes -> AES-256
    this.iv = keyAndIv.slice(32, 48); // 16 bytes -> IV
  }

  encryptAES(plainText) {
    const utf16Buf = Buffer.from(String(plainText), "utf16le");
    const cipher = crypto.createCipheriv("aes-256-cbc", this.key, this.iv);
    const encrypted = Buffer.concat([cipher.update(utf16Buf), cipher.final()]);
    return encrypted.toString("base64");
  }

  decryptAES(base64CipherText) {
    if (!base64CipherText) return "";
    const encBuf = Buffer.from(String(base64CipherText), "base64");
    const decipher = crypto.createDecipheriv("aes-256-cbc", this.key, this.iv);
    const decrypted = Buffer.concat([decipher.update(encBuf), decipher.final()]);
    return decrypted.toString("utf16le");
  }

  encryptSHA256(plainText) {
    return crypto.createHash("sha256").update(String(plainText).trim(), "utf8").digest("hex");
  }
}

// ============================================================================
// RESOLUCIÓN DE CREDENCIALES BNC (BD POR COMERCIO/GLOBAL O VARIABLES .ENV)
// ============================================================================
function resolveBncCredentials(config) {
  const cfg = config || {};
  return {
    baseUrl: normalizeBncBaseUrl(cfg.api_base_url || cfg.apiBaseUrl || process.env.BNC_API_URL),
    clientGUID: String(cfg.api_key || cfg.clientGUID || process.env.BNC_CLIENT_GUID || "").trim(),
    masterKey: String(cfg.client_secret || cfg.masterKey || process.env.BNC_MASTER_KEY || "").trim(),
    clientID: formatBncClientId(cfg.account_rif || cfg.clientID || process.env.BNC_CLIENT_ID || ""),
    accountNumber: String(cfg.account_number || cfg.accountNumber || cfg.merchant_id || process.env.BNC_ACCOUNT_NUMBER || "")
      .replace(/\D/g, ""),
    accountPhone: formatBncPhone(cfg.account_phone || cfg.accountPhone || process.env.BNC_ACCOUNT_PHONE || ""),
    swTestOperation:
      typeof cfg.swTestOperation === "boolean"
        ? cfg.swTestOperation
        : String(process.env.BNC_TEST_OPERATION || "false").toLowerCase() === "true"
  };
}

function buildEncryptedEnvelope(creds, innerObj, keyToUse) {
  const jsonStr = JSON.stringify(innerObj);
  const cypher = new BncDataCypher(keyToUse);
  return {
    envelope: {
      ClientGUID: creds.clientGUID,
      Reference: generateDailyUniqueReference(),
      Value: cypher.encryptAES(jsonStr),
      Validation: cypher.encryptSHA256(jsonStr),
      swTestOperation: Boolean(creds.swTestOperation)
    },
    cypher
  };
}

async function rawBncPost(baseUrl, apiPath, envelope, timeoutMs) {
  const url = `${normalizeBncBaseUrl(baseUrl)}${apiPath.startsWith("/") ? apiPath : "/" + apiPath}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(envelope),
    agent: url.startsWith("https://") ? bncHttpsAgent : undefined,
    timeout: timeoutMs || 12000
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { status: "KO", message: text.slice(0, 240) };
  }
  return { ok: res.ok, httpStatus: res.status, data: json };
}

// ============================================================================
// AUTENTICACIÓN DIARIA (`POST /api/Auth/LogOn` -> `WorkingKey`)
// ============================================================================
async function logOn(config, forceRefresh) {
  const creds = resolveBncCredentials(config);
  if (!creds.clientGUID || !creds.masterKey) {
    throw new Error("Faltan credenciales BNC: ClientGUID y MasterKey.");
  }

  const todayVe = getVenezuelaDateString();
  const cached = workingKeyCache.get(creds.clientGUID);
  if (!forceRefresh && cached && cached.dayKey === todayVe && cached.workingKey) {
    return {
      workingKey: cached.workingKey,
      cached: true,
      dayKey: todayVe
    };
  }

  const { envelope, cypher } = buildEncryptedEnvelope(
    creds,
    { ClientGUID: creds.clientGUID },
    creds.masterKey
  );

  const res = await rawBncPost(creds.baseUrl, "/api/Auth/LogOn", envelope, 12000);
  const raw = res.data || {};

  if (!res.ok || String(raw.status || "").toUpperCase() !== "OK" || !raw.value) {
    throw new Error(raw.message || `Error en Auth/LogOn de BNC (HTTP ${res.httpStatus}).`);
  }

  const decryptedStr = cypher.decryptAES(raw.value);
  let decrypted = {};
  try {
    decrypted = JSON.parse(decryptedStr);
  } catch {
    throw new Error("No se pudo descifrar WorkingKey de BNC. Verifica tu MasterKey.");
  }

  if (!decrypted.WorkingKey) {
    throw new Error("BNC no devolvió WorkingKey en Auth/LogOn.");
  }

  workingKeyCache.set(creds.clientGUID, {
    workingKey: decrypted.WorkingKey,
    dayKey: todayVe,
    fetchedAt: Date.now()
  });

  return {
    workingKey: decrypted.WorkingKey,
    cached: false,
    dayKey: todayVe,
    message: raw.message || "Sesión BNC iniciada."
  };
}

// ============================================================================
// INVOCACIÓN CIFRADA CON WORKINGKEY + AUTO-RENOVACIÓN ANTE CÓDIGO `RWK`
// ============================================================================
async function invokeBncOperation(config, apiPath, innerPayload, isRetry) {
  const creds = resolveBncCredentials(config);
  if (!creds.clientGUID || !creds.masterKey) {
    throw new Error("Faltan credenciales BNC (ClientGUID y MasterKey).");
  }

  const auth = await logOn(creds, Boolean(isRetry));
  const { envelope, cypher } = buildEncryptedEnvelope(creds, innerPayload || {}, auth.workingKey);
  const res = await rawBncPost(creds.baseUrl, apiPath, envelope, 14000);
  const raw = res.data || {};

  const statusUpper = String(raw.status || "").toUpperCase();
  const msgStr = String(raw.message || "");

  // Regla oficial BNC: si retorna "RWK" (Refresh Working Key), renovar y reintentar 1 vez
  const needsRwk =
    !isRetry &&
    (statusUpper === "RWK" ||
      msgStr.toUpperCase().includes("RWK") ||
      msgStr.toLowerCase().includes("working key") ||
      msgStr.toLowerCase().includes("llave de trabajo"));

  if (needsRwk) {
    workingKeyCache.delete(creds.clientGUID);
    return invokeBncOperation(config, apiPath, innerPayload, true);
  }

  let decryptedValue = null;
  if (raw.value && typeof raw.value === "string") {
    try {
      const decText = cypher.decryptAES(raw.value);
      decryptedValue = decText ? JSON.parse(decText) : null;
    } catch {
      decryptedValue = raw.value;
    }
  } else if (raw.value && typeof raw.value === "object") {
    decryptedValue = raw.value;
  }

  return {
    ok: res.ok && statusUpper === "OK",
    httpStatus: res.httpStatus,
    status: raw.status || (res.ok ? "OK" : "KO"),
    message: msgStr,
    data: decryptedValue
  };
}

// ============================================================================
// MÉTODOS DE NEGOCIO BNC (VALIDACIÓN PAGOS, SALDO, HISTORIAL, TASAS BCV, C2P)
// ============================================================================
async function checkWelcomeHome(config) {
  const creds = resolveBncCredentials(config);
  const url = `${creds.baseUrl}/api/welcome/home`;
  try {
    const res = await fetch(url, {
      method: "GET",
      agent: url.startsWith("https://") ? bncHttpsAgent : undefined,
      timeout: 7000
    });
    const text = await res.text();
    return { reachable: res.ok, httpStatus: res.status, url, preview: text.slice(0, 140) };
  } catch (err) {
    return { reachable: false, httpStatus: 0, url, error: err.message };
  }
}

async function validateP2P(config, payment) {
  const creds = resolveBncCredentials(config);
  const payload = {
    AccountNumber: creds.accountNumber,
    BankCode: parseBankCodeNumber(payment.originBank || payment.bankCode || "0191"),
    PhoneNumber: formatBncPhone(payment.payerPhone || payment.phoneNumber || ""),
    ClientID: creds.clientID,
    Reference: String(payment.reference || "").replace(/\D/g, ""),
    RequestDate: payment.paymentDate || getVenezuelaDateString(),
    Amount: Number(Number(payment.amountBs || 0).toFixed(2)),
    ChildClientID: payment.childClientID || "",
    BranchID: payment.branchID || ""
  };
  return invokeBncOperation(creds, "/api/Position/ValidateP2P", payload, false);
}

async function validateByReference(config, payment) {
  const creds = resolveBncCredentials(config);
  const payload = {
    ClientID: creds.clientID,
    AccountNumber: creds.accountNumber,
    Reference: String(payment.reference || "").replace(/\D/g, ""),
    Amount: Number(Number(payment.amountBs || 0).toFixed(2)),
    DateMovement: payment.paymentDate || getVenezuelaDateString(),
    ChildClientID: payment.childClientID || "",
    BranchID: payment.branchID || ""
  };
  return invokeBncOperation(creds, "/api/Position/Validate", payload, false);
}

async function validateExistence(config, payment) {
  const creds = resolveBncCredentials(config);
  const payload = {
    AccountNumber: creds.accountNumber,
    BankCode: parseBankCodeNumber(payment.originBank || payment.bankCode || "0191"),
    PhoneNumber: formatBncPhone(payment.payerPhone || payment.phoneNumber || ""),
    ClientID: creds.clientID,
    RequestDate: payment.paymentDate || getVenezuelaDateString(),
    Amount: Number(Number(payment.amountBs || 0).toFixed(2)),
    ChildClientID: payment.childClientID || "",
    BranchID: payment.branchID || ""
  };
  return invokeBncOperation(creds, "/api/Position/ValidateExistence", payload, false);
}

/**
 * Validación inteligente de Pago Móvil BNC:
 *  - Si tiene teléfono pagador + referencia -> usa `ValidateP2P` (y respalda con `Validate` si el banco origen no coincidía)
 *  - Si solo tiene referencia + monto -> usa `Validate`
 *  - Si tiene teléfono + monto sin referencia -> usa `ValidateExistence`
 */
async function verifyPaymentSmart(config, payment) {
  const creds = resolveBncCredentials(config);
  if (!creds.clientGUID || !creds.masterKey) {
    return {
      verified: false,
      mode: "BANK_API",
      provider: "Banco Nacional de Crédito (BNC)",
      bankCode: "0191",
      status: "PENDING_CREDENTIALS",
      reference: String((payment && payment.reference) || ""),
      message: "Faltan ClientGUID y MasterKey de BNC. Cárgalos en el Panel Bancario o Variables de Railway."
    };
  }
  if (!creds.clientID || !creds.accountNumber) {
    return {
      verified: false,
      mode: "BANK_API",
      provider: "Banco Nacional de Crédito (BNC)",
      bankCode: "0191",
      status: "PENDING_ACCOUNT_DATA",
      reference: String((payment && payment.reference) || ""),
      message: "Falta RIF/C.I. (ClientID) o Número de Cuenta BNC (20 dígitos) en la configuración bancaria."
    };
  }

  const cleanRef = String((payment && payment.reference) || "").replace(/\D/g, "");
  const cleanPhone = formatBncPhone((payment && payment.payerPhone) || "");

  try {
    let result;
    let endpointUsed;

    if (cleanRef && cleanPhone) {
      endpointUsed = "/api/Position/ValidateP2P";
      result = await validateP2P(creds, payment);
      if (!result.data || result.data.MovementExists !== true) {
        // Respaldo con Validate por si el cliente escribió mal su código de banco origen
        const byRef = await validateByReference(creds, payment);
        if (byRef.data && byRef.data.MovementExists === true) {
          result = byRef;
          endpointUsed = "/api/Position/Validate";
        }
      }
    } else if (cleanRef) {
      endpointUsed = "/api/Position/Validate";
      result = await validateByReference(creds, payment);
    } else if (cleanPhone) {
      endpointUsed = "/api/Position/ValidateExistence";
      result = await validateExistence(creds, payment);
    } else {
      return {
        verified: false,
        mode: "BANK_API",
        provider: "Banco Nacional de Crédito (BNC)",
        bankCode: "0191",
        status: "MISSING_PAYMENT_PARAMS",
        message: "Se requiere al menos número de referencia o teléfono pagador para validar en BNC."
      };
    }

    const d = result.data && typeof result.data === "object" ? result.data : {};
    const exists = Boolean(result.ok && d.MovementExists === true);

    return {
      verified: exists,
      mode: "BANK_API",
      provider: "Banco Nacional de Crédito (BNC)",
      bankCode: "0191",
      endpoint: endpointUsed,
      httpStatus: result.httpStatus,
      status: exists ? "APPROVED_BNC_VERIFIED" : "NOT_FOUND_IN_BNC",
      reference: cleanRef || d.ControlNumber || "",
      controlNumber: d.ControlNumber || "",
      movementDate: d.Date || "",
      amountConfirmedBs: Number(d.Amount || 0),
      concept: d.Concept || "",
      bankResponse: d,
      message: exists
        ? `Pago Móvil verificado automáticamente en BNC (Control #${d.ControlNumber || cleanRef} · Bs. ${Number(d.Amount || 0).toFixed(2)}).`
        : result.message || `BNC consultado (${endpointUsed}): movimiento aún no confirmado para Ref #${cleanRef}.`
    };
  } catch (err) {
    return {
      verified: false,
      mode: "BANK_API",
      provider: "Banco Nacional de Crédito (BNC)",
      bankCode: "0191",
      status: "BNC_ERROR",
      reference: cleanRef,
      message: `Error comunicando con API BNC: ${err.message}`
    };
  }
}

async function getBalance(config) {
  const creds = resolveBncCredentials(config);
  return invokeBncOperation(
    creds,
    "/api/Position/FullBalance",
    { ClientID: creds.clientID, ChildClientID: "", BranchID: "" },
    false
  );
}

async function getHistory(config) {
  const creds = resolveBncCredentials(config);
  return invokeBncOperation(
    creds,
    "/api/Position/History",
    { ClientID: creds.clientID, AccountNumber: creds.accountNumber, ChildClientID: "", BranchID: "" },
    false
  );
}

async function getExchangeRates(config) {
  const creds = resolveBncCredentials(config);
  const res = await invokeBncOperation(creds, "/api/Services/ExchangeRates", {}, false);
  if (res.ok && res.data && (res.data.PriceRateUSD || res.data.PriceRateBCV)) {
    return res;
  }
  return invokeBncOperation(creds, "/api/Services/BCVRates", {}, false);
}

async function getBanks(config) {
  const creds = resolveBncCredentials(config);
  return invokeBncOperation(creds, "/api/Services/Banks", {}, false);
}

async function sendC2P(config, c2p) {
  const creds = resolveBncCredentials(config);
  const payload = {
    DebtorBankCode: parseBankCodeNumber(c2p.debtorBankCode || "0191"),
    DebtorCellPhone: formatBncPhone(c2p.debtorCellPhone),
    DebtorID: formatBncClientId(c2p.debtorID),
    Amount: Number(Number(c2p.amountBs || c2p.amount || 0).toFixed(2)),
    Token: String(c2p.token || "").trim(),
    Terminal: String(c2p.terminal || process.env.BNC_TERMINAL || "").trim(),
    ChildClientID: c2p.childClientID || "",
    BranchID: c2p.branchID || ""
  };
  return invokeBncOperation(creds, "/api/MobPayment/SendC2P", payload, false);
}

async function generateP2PQr(config, { amountBs, description }) {
  const creds = resolveBncCredentials(config);
  return invokeBncOperation(
    creds,
    "/api/MobPayment/GenerateP2PQr",
    {
      BankCode: "0191",
      description: String(description || "Pago SINKROO").slice(0, 40),
      amount: Number(amountBs || 1).toFixed(2)
    },
    false
  );
}

module.exports = {
  DEFAULT_BNC_BASE_URL,
  BncDataCypher,
  resolveBncCredentials,
  checkWelcomeHome,
  logOn,
  invokeBncOperation,
  validateP2P,
  validateByReference,
  validateExistence,
  verifyPaymentSmart,
  getBalance,
  getHistory,
  getExchangeRates,
  getBanks,
  sendC2P,
  generateP2PQr
};
