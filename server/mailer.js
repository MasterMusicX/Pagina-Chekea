/**
 * ============================================================================
 * SINKR∞ — SERVICIO DE CORREOS AUTOMÁTICOS (ALERTAS DE CUOTA + REPORTE SEMANAL)
 * ============================================================================
 * Envía correos personalizados usando SMTP estándar (Gmail App Password,
 * Brevo, Resend SMTP, Zoho, etc.) configurado en variables de entorno:
 *   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, APP_PUBLIC_URL
 *
 * Si SMTP aún no está configurado, registra el envío en consola y operation_logs
 * sin interrumpir nunca el funcionamiento del bot ni del servidor.
 */

"use strict";

let nodemailer = null;
try {
  nodemailer = require("nodemailer");
} catch {
  nodemailer = null;
}

const APP_PUBLIC_URL = (process.env.APP_PUBLIC_URL || "https://pagina-chekea-production.up.railway.app").replace(/\/+$/, "");

function isSmtpConfigured() {
  return Boolean(
    nodemailer &&
      process.env.SMTP_HOST &&
      process.env.SMTP_USER &&
      process.env.SMTP_PASS
  );
}

let cachedTransporter = null;
function getTransporter() {
  if (!isSmtpConfigured()) return null;
  if (cachedTransporter) return cachedTransporter;
  const port = Number(process.env.SMTP_PORT || 587);
  cachedTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  return cachedTransporter;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function wrapEmailLayout(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px;background:#f4f7fb;font-family:Inter,Arial,sans-serif;color:#111827;">
  <div style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:linear-gradient(135deg,#071a3a 0%,#0e6fd8 65%,#1bc7b8 100%);padding:26px 28px;color:#ffffff;">
      <div style="font-size:22px;font-weight:800;letter-spacing:0.5px;">SINKR&#8734;</div>
      <div style="font-size:12px;opacity:0.88;margin-top:4px;">AUTOMATIZACIÓN Y VERIFICACIÓN AL MOMENTO</div>
    </div>
    <div style="padding:28px;">
      <h2 style="margin:0 0 14px;font-size:20px;color:#0f172a;">${escapeHtml(title)}</h2>
      ${bodyHtml}
      <div style="margin-top:26px;padding-top:16px;border-top:1px solid #e5e7eb;font-size:12px;color:#64748b;">
        Este es un mensaje automático de <strong>SINKR&#8734;</strong>. Puedes administrar tu bot, inventario y plan en
        <a href="${APP_PUBLIC_URL}/dashboard.html" style="color:#0071e3;text-decoration:none;font-weight:600;">tu Dashboard</a>.
      </div>
    </div>
  </div>
</body>
</html>`;
}

async function sendEmail({ to, subject, html, text }) {
  const recipient = String(to || "").trim();
  if (!recipient || !recipient.includes("@")) {
    return { sent: false, reason: "INVALID_RECIPIENT" };
  }
  const transporter = getTransporter();
  if (!transporter) {
    console.log(`[Mailer] (SMTP pendiente de configurar) Para: ${recipient} | Asunto: ${subject}`);
    return { sent: false, reason: "SMTP_NOT_CONFIGURED", to: recipient, subject };
  }
  try {
    const from = process.env.SMTP_FROM || `"SINKR∞" <${process.env.SMTP_USER}>`;
    const info = await transporter.sendMail({ from, to: recipient, subject, html, text });
    console.log(`[Mailer] Correo enviado a ${recipient}: ${subject} (id=${info.messageId})`);
    return { sent: true, messageId: info.messageId, to: recipient, subject };
  } catch (err) {
    console.error(`[Mailer] Error enviando correo a ${recipient}:`, err.message);
    return { sent: false, reason: err.message, to: recipient, subject };
  }
}

async function sendQuotaExhaustedEmail(client) {
  const limit = Number(client.message_limit || 500);
  const used = Number(client.messages_used || limit);
  const subject = `⚠️ SINKR∞: Alcanzaste el límite de ${limit.toLocaleString("es-VE")} mensajes en ${client.business_name}`;
  const html = wrapEmailLayout(
    "Se agotaron los mensajes IA de tu plan",
    `<p style="margin:0 0 12px;line-height:1.6;">Hola <strong>${escapeHtml(client.full_name)}</strong>,</p>
     <p style="margin:0 0 14px;line-height:1.6;">
       Tu negocio <strong>${escapeHtml(client.business_name)}</strong> (Plan <strong>${escapeHtml(client.plan_tier)}</strong>) ha consumido
       <strong>${used.toLocaleString("es-VE")} de ${limit.toLocaleString("es-VE")} mensajes</strong> disponibles en tu ciclo actual.
     </p>
     <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:14px 16px;margin:16px 0;color:#9a3412;font-size:14px;">
       Tu bot ha sido pausado temporalmente para evitar cargos inesperados. Amplía tu paquete de mensajes (500 / 1.500 / 15.000) para seguir vendiendo 24/7.
     </div>
     <p style="margin:20px 0 0;">
       <a href="${APP_PUBLIC_URL}/planes.html" style="display:inline-block;background:#0071e3;color:#ffffff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:600;">
         Ampliar mi paquete de mensajes
       </a>
     </p>`
  );
  const text = `Hola ${client.full_name}, ${client.business_name} consumió ${used}/${limit} mensajes de IA. Amplía tu paquete en ${APP_PUBLIC_URL}/planes.html`;
  return sendEmail({ to: client.email, subject, html, text });
}

async function sendTrialExpiredEmail(client) {
  const subject = `⏳ SINKR∞: Tu demo gratis de 7 días finalizó — ${client.business_name}`;
  const html = wrapEmailLayout(
    "Tu período de prueba de 7 días ha finalizado",
    `<p style="margin:0 0 12px;line-height:1.6;">Hola <strong>${escapeHtml(client.full_name)}</strong>,</p>
     <p style="margin:0 0 14px;line-height:1.6;">
       Han transcurrido los <strong>7 días de demo gratuita</strong> para <strong>${escapeHtml(client.business_name)}</strong>.
       Tu bot y el acceso operativo han quedado pausados automáticamente.
     </p>
     <p style="margin:0 0 18px;line-height:1.6;">
       Conservamos todo tu inventario y configuración intactos. Activa tu Plan Estándar, Pro o Gold para reactivar tu bot al instante.
     </p>
     <p style="margin:20px 0 0;">
       <a href="${APP_PUBLIC_URL}/planes.html" style="display:inline-block;background:#0071e3;color:#ffffff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:600;">
         Activar mi Plan ahora
       </a>
     </p>`
  );
  const text = `Hola ${client.full_name}, finalizó tu demo de 7 días para ${client.business_name}. Activa tu plan en ${APP_PUBLIC_URL}/planes.html`;
  return sendEmail({ to: client.email, subject, html, text });
}

async function sendWeeklyUsageReportEmail(client) {
  const limit = Number(client.message_limit || 500);
  const used = Number(client.messages_used || 0);
  const remaining = Math.max(0, limit - used);
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const trialNote =
    client.payment_status === "TRIAL" && client.trial_ends_at
      ? `<p style="margin:12px 0 0;font-size:13px;color:#0369a1;">Demo gratuita activa hasta: <strong>${new Date(client.trial_ends_at).toLocaleDateString("es-VE")}</strong>.</p>`
      : "";

  const subject = `📊 Reporte Semanal SINKR∞: te quedan ${remaining.toLocaleString("es-VE")} mensajes — ${client.business_name}`;
  const html = wrapEmailLayout(
    `Resumen semanal de ${client.business_name}`,
    `<p style="margin:0 0 14px;line-height:1.6;">Hola <strong>${escapeHtml(client.full_name)}</strong>, aquí tienes el estado semanal de tu asistente IA <strong>${escapeHtml(client.bot_name || "Max")}</strong>:</p>
     <table style="width:100%;border-collapse:collapse;margin:14px 0;background:#f8fafc;border-radius:12px;overflow:hidden;">
       <tr>
         <td style="padding:14px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#475569;">Plan activo</td>
         <td style="padding:14px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:700;text-align:right;">${escapeHtml(client.plan_tier)}</td>
       </tr>
       <tr>
         <td style="padding:14px;border-bottom:1px solid #e2e8f0;font-size:13px;color:#475569;">Mensajes utilizados</td>
         <td style="padding:14px;border-bottom:1px solid #e2e8f0;font-size:14px;font-weight:700;text-align:right;color:#0071e3;">${used.toLocaleString("es-VE")} / ${limit.toLocaleString("es-VE")} (${pct}%)</td>
       </tr>
       <tr>
         <td style="padding:14px;font-size:13px;color:#475569;">Mensajes restantes</td>
         <td style="padding:14px;font-size:16px;font-weight:800;text-align:right;color:${remaining <= limit * 0.15 ? "#dc2626" : "#16a34a"};">${remaining.toLocaleString("es-VE")}</td>
       </tr>
     </table>
     <div style="background:#e2e8f0;border-radius:999px;height:10px;overflow:hidden;margin:10px 0 16px;">
       <div style="width:${pct}%;background:${pct >= 90 ? "#dc2626" : "#0071e3"};height:100%;"></div>
     </div>
     ${trialNote}
     <p style="margin:20px 0 0;">
       <a href="${APP_PUBLIC_URL}/dashboard.html" style="display:inline-block;background:#0071e3;color:#ffffff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:600;">
         Ver mi Dashboard SINKR∞
       </a>
     </p>`
  );
  const text = `Reporte Semanal SINKR∞ (${client.business_name}): Usados ${used}/${limit} mensajes (${pct}%). Restantes: ${remaining}. Dashboard: ${APP_PUBLIC_URL}/dashboard.html`;
  return sendEmail({ to: client.email, subject, html, text });
}

module.exports = {
  isSmtpConfigured,
  sendEmail,
  sendQuotaExhaustedEmail,
  sendTrialExpiredEmail,
  sendWeeklyUsageReportEmail
};
