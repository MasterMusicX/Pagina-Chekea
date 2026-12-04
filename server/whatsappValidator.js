/**
 * ============================================================================
 * SINKR∞ — VALIDADOR DE PAGOS DIRECTO POR WHATSAPP (SIN NECESIDAD DE DASHBOARD)
 * ============================================================================
 * Permite afiliar la API bancaria a cualquier negocio y validar/aprobar pagos
 * directamente desde el WhatsApp del dueño o cajeros autorizados, SIN abrir
 * la página web ni el dashboard principal:
 *
 * Comandos disponibles desde un número autorizado (`owner_whatsapp_phones`):
 *  - !validar <ref> [monto_bs] [telefono] [banco]  -> Verifica en BNC Push o API Bancaria en vivo
 *  - !aprobar <PED-XXXX | ref>                     -> Aprueba pago pendiente, descuenta stock y avisa al cliente
 *  - !rechazar <PED-XXXX | ref>                    -> Rechaza pago sin tocar stock y avisa al cliente
 *  - !pendientes                                   -> Lista pagos pendientes por aprobar
 *  - !saldo                                        -> Consulta saldo BNC en tiempo real
 *  - !movimientos                                  -> Últimos pagos recibidos (BNC Push + API History)
 *  - !tasa                                         -> Tasa BCV oficial en vivo
 *  - !ayuda / !caja                                -> Guía rápida de comandos de caja por WhatsApp
 */

"use strict";

const bncClient = require("./bncClient");
const bncPush = require("./bncPush");
const { verifyBankPayment } = require("./bankApi");

function parseOwnerPhonesList(raw) {
  return String(raw || "")
    .split(/[,;\n]+/)
    .map((p) => bncPush.last10Digits(p))
    .filter((p) => p.length >= 10);
}

function formatOwnerPhonesRaw(raw) {
  return String(raw || "")
    .split(/[,;\n]+/)
    .map((p) => String(p || "").replace(/\D/g, ""))
    .filter((p) => p.length >= 10)
    .map((p) => (p.startsWith("0") && p.length === 11 ? `58${p.slice(1)}` : p.length === 10 ? `58${p}` : p));
}

/**
 * Determina si un número de WhatsApp entrante pertenece a un dueño/cajero autorizado
 * de algún negocio afiliado.
 */
async function findAuthorizedBusinessByPhone(pool, incomingPhone) {
  const phone10 = bncPush.last10Digits(incomingPhone);
  if (!pool || phone10.length < 10) return null;

  const res = await pool.query(
    `SELECT b.*, c.id AS client_id, c.business_name, c.email, c.phone AS client_phone, c.whatsapp_phone
     FROM bank_integrations b
     JOIN web_clients c ON c.tenant_id = b.tenant_id
     WHERE c.is_active = true
       AND (b.owner_whatsapp_phones IS NOT NULL AND b.owner_whatsapp_phones <> '')`
  );

  for (const row of res.rows) {
    const allowed = parseOwnerPhonesList(row.owner_whatsapp_phones);
    if (allowed.includes(phone10)) {
      return row;
    }
  }
  return null;
}

/**
 * Envía una alerta directa al WhatsApp de los dueños/cajeros autorizados del negocio
 * (para que puedan validar pagos sin entrar a la web).
 */
async function notifyBusinessOwnersViaWhatsApp(pool, whatsappBot, tenantId, messageText) {
  if (!pool || !whatsappBot || !tenantId || !messageText) return 0;
  try {
    const res = await pool.query(
      `SELECT owner_whatsapp_phones, whatsapp_auto_notify FROM bank_integrations WHERE tenant_id = $1 LIMIT 1`,
      [tenantId]
    );
    if (!res.rows.length) return 0;
    const row = res.rows[0];
    if (row.whatsapp_auto_notify === false) return 0;
    const phones = formatOwnerPhonesRaw(row.owner_whatsapp_phones);
    let sent = 0;
    for (const ph of phones) {
      const ok = await whatsappBot.sendTextMessage(ph, messageText);
      if (ok) sent++;
    }
    return sent;
  } catch {
    return 0;
  }
}

/**
 * Detecta y ejecuta comandos de caja/validación enviados por el dueño desde WhatsApp.
 * Devuelve un string de respuesta si fue un comando de dueño, o `null` para seguir flujo normal.
 */
async function tryHandleOwnerWhatsAppCommand(deps, { phone, text }) {
  const {
    pool,
    whatsappBot,
    getLiveBcvRate,
    approvePendingPaymentAtomic,
    rejectPendingPaymentAtomic,
    recordUsage
  } = deps;

  const trimmed = String(text || "").trim();
  if (!trimmed) return null;

  // Verificar si el mensaje tiene formato de comando de caja (evita interceptar saludos casuales)
  const cmdMatch = trimmed.match(/^[!\/]?(validar|verificar|aprobar|rechazar|pendientes|saldo|movimientos|tasa|caja|ayuda(?:\s+pagos)?)\b(.*)$/i);
  if (!cmdMatch) return null;

  const biz = await findAuthorizedBusinessByPhone(pool, phone);
  if (!biz) return null;

  const command = cmdMatch[1].toLowerCase().split(/\s+/)[0];
  const rest = String(cmdMatch[2] || "").trim();
  const tenantId = biz.tenant_id;
  const bizName = biz.business_name || "Tu Negocio";

  // 1) AYUDA / CAJA
  if (command === "ayuda" || command === "caja") {
    return [
      `*SINKR∞ · Caja WhatsApp (${bizName})*`,
      `Opera tus cobros sin abrir la web ni el dashboard:`,
      ``,
      `• *validar <ref> [montoBs] [telf] [banco]* — Verifica un Pago Móvil/TRF al instante en BNC Push o API Bancaria.`,
      `• *aprobar <PED-XXXX o ref>* — Aprueba pago pendiente, descuenta stock y notifica al cliente.`,
      `• *rechazar <PED-XXXX o ref>* — Rechaza pago pendiente sin tocar inventario.`,
      `• *pendientes* — Ver pagos esperando aprobación.`,
      `• *saldo* — Consultar saldo actual en BNC.`,
      `• *movimientos* — Ver últimos pagos recibidos.`,
      `• *tasa* — Ver tasa BCV oficial en vivo.`
    ].join("\n");
  }

  // 2) TASA BCV
  if (command === "tasa") {
    const bcv = await getLiveBcvRate(false);
    return `*Tasa BCV Oficial (${bizName})*\n1 USD = *Bs ${Number(bcv.rate).toFixed(2)}*\nFuente: ${bcv.source}`;
  }

  // 3) PENDIENTES
  if (command === "pendientes") {
    const q = await pool.query(
      `SELECT order_code, reference, customer_name, product_name, quantity, amount_bs, amount_usd, created_at
       FROM pending_payments
       WHERE tenant_id = $1 AND status = 'PENDING'
       ORDER BY created_at DESC LIMIT 8`,
      [tenantId]
    );
    if (!q.rows.length) {
      return `*${bizName}* — No tienes pagos pendientes por validar en este momento.`;
    }
    const lines = q.rows.map((p, idx) =>
      `${idx + 1}. *${p.order_code}* | Ref *#${p.reference}* | Bs ${Number(p.amount_bs).toFixed(2)} ($${Number(p.amount_usd).toFixed(2)}) | ${p.quantity}x ${p.product_name} (${p.customer_name || "Cliente"})`
    );
    return `*Pagos Pendientes · ${bizName} (${q.rows.length})*\n\n${lines.join("\n")}\n\nResponde: *aprobar PED-XXXX* o *rechazar PED-XXXX*`;
  }

  // 4) APROBAR
  if (command === "aprobar") {
    if (!rest) return "Indica el código de pedido o referencia. Ejemplo: *aprobar PED-1234* o *aprobar 849201*";
    const token = rest.split(/\s+/)[0].replace(/^#/, "").trim();
    const found = await pool.query(
      `SELECT id FROM pending_payments
       WHERE tenant_id = $1 AND status = 'PENDING'
         AND (UPPER(order_code) = UPPER($2) OR reference = $2 OR RIGHT(reference, 6) = RIGHT($2, 6))
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, token]
    );
    if (!found.rows.length) {
      return `No encontré ningún pago pendiente con código o referencia *${token}*. Envía *pendientes* para ver la lista.`;
    }
    const result = await approvePendingPaymentAtomic(tenantId, found.rows[0].id, `WHATSAPP:${phone}`);
    if (!result.ok) {
      return `No se pudo aprobar: ${result.error}`;
    }
    const p = result.payment;
    return [
      `*PAGO APROBADO POR WHATSAPP*`,
      `Pedido: *${p.orderCode}* · Ref *#${p.reference}*`,
      `Producto: ${p.quantity}x ${p.productName}`,
      `Stock oficial: ${result.stockDeducted ? `Descontado (restan ${result.remainingStock})` : "Sin SKU asociado"}`,
      `Cliente notificado por WhatsApp: ${result.whatsappNotified ? "Sí" : "No tenía teléfono registrado"}`
    ].join("\n");
  }

  // 5) RECHAZAR
  if (command === "rechazar") {
    if (!rest) return "Indica el código de pedido o referencia. Ejemplo: *rechazar PED-1234*";
    const parts = rest.split(/\s+/);
    const token = parts[0].replace(/^#/, "").trim();
    const reason = parts.slice(1).join(" ") || "No confirmado en caja";
    const found = await pool.query(
      `SELECT id FROM pending_payments
       WHERE tenant_id = $1 AND status = 'PENDING'
         AND (UPPER(order_code) = UPPER($2) OR reference = $2 OR RIGHT(reference, 6) = RIGHT($2, 6))
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, token]
    );
    if (!found.rows.length) {
      return `No encontré ningún pago pendiente con *${token}*.`;
    }
    const result = await rejectPendingPaymentAtomic(tenantId, found.rows[0].id, `WHATSAPP:${phone}`, reason);
    if (!result.ok) return `No se pudo rechazar: ${result.error}`;
    return `*PAGO RECHAZADO* · Pedido *${result.payment.orderCode}* (Ref #${result.payment.reference}). Tu stock se mantuvo intacto.`;
  }

  // 6) VALIDAR / VERIFICAR PAGO EN VIVO (BNC Push primero -> API Bancaria después)
  if (command === "validar" || command === "verificar") {
    const tokens = rest.replace(/^pago\s+/i, "").split(/\s+/).filter(Boolean);
    const refRaw = tokens[0] ? tokens[0].replace(/^#/, "") : "";
    const cleanRef = bncPush.normalizeDigits(refRaw);
    if (cleanRef.length < 4) {
      return "Uso: *validar <referencia> [montoBs] [telefono] [codBanco]*\nEjemplo: *validar 849201 1250 04121234567 0105*";
    }

    const amountBs = tokens[1] ? Number(String(tokens[1]).replace(",", ".")) : 0;
    const payerPhone = tokens[2] || "";
    const originBank = tokens[3] || "0191";

    // Paso A: Revisar BNC NotificationPush V2.0 (instantáneo)
    const pushHit = await bncPush.findUnusedBncPushMatch(pool, tenantId, cleanRef, amountBs, payerPhone);
    if (pushHit) {
      await pool.query(
        `UPDATE bnc_push_notifications
         SET process_status = 'VERIFIED_WHATSAPP', matched_note = $1, processed_at = NOW()
         WHERE id = $2`,
        [`Validado vía WhatsApp por ${phone}`, pushHit.id]
      );
      if (recordUsage) recordUsage(tenantId, "BANK_VERIFY", "whatsapp_owner_push_verify", 0, 5);
      return [
        `*PAGO VERIFICADO AL INSTANTE (BNC NotificationPush V2.0)*`,
        `Tipo: *${pushHit.payment_type}* · Ref Origen: *#${pushHit.origin_bank_reference || cleanRef}*`,
        pushHit.destiny_bank_reference ? `Ref BNC: *${pushHit.destiny_bank_reference}*` : null,
        `Monto: *Bs ${Number(pushHit.amount).toFixed(2)}*`,
        `Banco Origen: *${pushHit.origin_bank_code || "N/D"}*`,
        pushHit.client_phone ? `Teléfono Pagador: ${pushHit.client_phone}` : null,
        pushHit.concept ? `Concepto: ${pushHit.concept}` : null,
        `Estado: *MARCADO COMO CONSUMIDO (antiduplicado activo)*`
      ].filter(Boolean).join("\n");
    }

    // Paso B: Consultar API Bancaria afiliada en vivo (BNC ValidateP2P/Validate/ValidateExistence u otro banco)
    const check = await verifyBankPayment(biz, {
      reference: cleanRef,
      amountBs: Number.isFinite(amountBs) ? amountBs : 0,
      payerPhone,
      originBank
    });
    if (recordUsage) recordUsage(tenantId, "BANK_VERIFY", "whatsapp_owner_api_verify", 0, 0);

    if (check.verified) {
      return [
        `*PAGO CONFIRMADO EN BANCO (${check.provider})*`,
        `Referencia: *#${check.reference || cleanRef}*`,
        check.controlNumber ? `Nro Control: *${check.controlNumber}*` : null,
        check.amount ? `Monto: *Bs ${Number(check.amount).toFixed(2)}*` : null,
        `Detalle: ${check.message}`
      ].filter(Boolean).join("\n");
    }

    return [
      `*PAGO NO CONFIRMADO* (${check.provider || biz.provider})`,
      `Referencia consultada: *#${cleanRef}*`,
      `Motivo: ${check.message}`,
      `Consejo: Si es Pago Móvil BNC, incluye monto y teléfono: *validar ${cleanRef} 1250 04121234567 0105*`
    ].join("\n");
  }

  // 7) SALDO EN VIVO BNC
  if (command === "saldo") {
    try {
      const creds = bncClient.resolveBncCredentials(biz);
      if (!creds.clientGUID || !creds.masterKey) {
        return `Faltan credenciales BNC (ClientGUID y MasterKey) afiliadas a *${bizName}*.`;
      }
      const bal = await bncClient.getBalance(creds);
      const data = bal.data || {};
      const resumen = typeof data === "object"
        ? JSON.stringify(data).slice(0, 500)
        : String(data);
      return `*Saldo en vivo BNC (${bizName})*\nCuenta: ${creds.accountNumber || "Configurada"}\nRespuesta BNC:\n${resumen}`;
    } catch (err) {
      return `No se pudo consultar el saldo BNC: ${err.message}`;
    }
  }

  // 8) MOVIMIENTOS RECIENTES (BNC Push + API History)
  if (command === "movimientos") {
    const pushRows = await pool.query(
      `SELECT payment_type, origin_bank_reference, amount, origin_bank_code, client_phone, process_status, received_at
       FROM bnc_push_notifications
       WHERE environment = 'PROD' AND ($1::text IS NULL OR tenant_id = $1 OR tenant_id IS NULL)
       ORDER BY received_at DESC LIMIT 6`,
      [tenantId]
    );

    if (pushRows.rows.length) {
      const lines = pushRows.rows.map((r, i) =>
        `${i + 1}. *${r.payment_type}* Ref #${r.origin_bank_reference} · *Bs ${Number(r.amount).toFixed(2)}* · Banco ${r.origin_bank_code} · [${r.process_status}]`
      );
      return `*Últimos Pagos BNC NotificationPush (${bizName})*\n\n${lines.join("\n")}`;
    }

    try {
      const creds = bncClient.resolveBncCredentials(biz);
      if (!creds.clientGUID || !creds.masterKey || !creds.accountNumber) {
        return `Aún no hay notificaciones Push recibidas ni cuenta BNC configurada para *${bizName}*.`;
      }
      const hist = await bncClient.getHistory(creds);
      return `*Movimientos BNC (${bizName})*\n${JSON.stringify(hist.data || {}).slice(0, 700)}`;
    } catch (err) {
      return `Sin pagos Push recientes y error consultando historial BNC: ${err.message}`;
    }
  }

  return null;
}

module.exports = {
  parseOwnerPhonesList,
  formatOwnerPhonesRaw,
  findAuthorizedBusinessByPhone,
  notifyBusinessOwnersViaWhatsApp,
  tryHandleOwnerWhatsAppCommand
};
