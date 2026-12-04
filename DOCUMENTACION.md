# Documentación Técnica Completa — SINKR∞

**SINKR∞** (*Automatización y Verificación al Momento*) es una plataforma SaaS independiente desplegada en **Railway + Neon PostgreSQL** que unifica:
- Sitio web comercial multipágina en HTML/CSS/JavaScript puro con cambio de idioma instantáneo (**ES / EN**).
- Bot de ventas con Inteligencia Artificial en **WhatsApp** (`@whiskeysockets/baileys`, sin Chromium/Puppeteer).
- Motor IA resiliente de alta concurrencia con failover automático (**Google Gemini → OpenRouter → Catálogo Local en RAM**).
- Panel privado para clientes (`dashboard.html`) con carga de inventario en **Excel (`.xlsx`/`.xls`), PDF (`.pdf`), CSV y JSON**, alertas de Pago Móvil en tiempo real (dentro y fuera de la página) con descuento atómico de stock, contador de mensajes y bloqueo automático al vencer la demo gratuita de 7 días.
- Panel global Superadmin (`admin.html`) con gráficas SVG de consumo por empresa, gestión de cuentas comunes y superusuarios, configuración global de API bancaria y envío de reportes semanales.

---

## 1. Arquitectura General

```mermaid
flowchart TD
    U[Cliente / Navegador Web] -->|HTTPS Estático + API REST + SSE| S[server/server.js - Express Node 20]
    WA[Clientes en WhatsApp] <-->|WebSocket Baileys| B[server/whatsappBot.js]
    B <--> S
    S <-->|Pool max:25 + Caché RAM 30s| DB[(Neon PostgreSQL)]
    S -->|Plan A: Gemini Flash| AI[server/aiEngine.js]
    AI -->|Plan B Failover| OR[OpenRouter AI]
    AI -->|Plan C 0% caída| CAT[Motor Catálogo Local]
    S -->|Caché 1 hora + Plan B BNC| BCV[Cotizave / BNC - Tasa BCV]
    S -->|Validación Pagos + BNC 0191| BANK[server/bankApi.js + server/bncClient.js]
    S -->|Alertas + Reporte Semanal| MAIL[server/mailer.js - SMTP]
    S -->|SSE Push Tiempo Real| DASH[dashboard.html + sw-alerts.js]
```

---

## 2. Mapa de Archivos del Proyecto

### Backend (`server/`)
| Archivo | Responsabilidad |
| :--- | :--- |
| `server/server.js` | Servidor Express principal. Sirve el frontend estático (bloqueando archivos sensibles), maneja autenticación `scrypt + JWT + X-API-Key`, tasa BCV en vivo (Cotizave con caché 1h), inventario (manual, CSV, JSON, Excel y PDF), cuotas de mensajes, bloqueo de demo 7 días, alertas de pago en tiempo real (SSE) con descuento atómico de stock, API SaaS v1 y Panel Superadmin. |
| `server/aiEngine.js` | Orquestador de IA diseñado para alta concurrencia (1.000+ consultas simultáneas). Implementa semáforo (`AI_MAX_CONCURRENT`), *Circuit Breaker* de 45s por proveedor, filtro inteligente de los 25 productos más relevantes (ahorra >60% de tokens) y failover automático: **Google Gemini** (`gemini-flash-lite-latest` → `gemini-flash-latest` → `gemini-3.5-flash-lite` → `gemini-3.8-flash`) → **OpenRouter** → **Motor Local de Catálogo**. |
| `server/whatsappBot.js` | Motor nativo de WhatsApp basado en `@whiskeysockets/baileys@6.7.16`. Genera código QR en ~2 segundos (~30 MB RAM), soporta *Pairing Code* de 8 dígitos, reconexión automática, persistencia en `.wwebjs_auth/baileys_session` y envío de confirmaciones de pago (`sendTextMessage`). |
| `server/bankApi.js` | Adaptador modular *plug & play* para APIs bancarias venezolanas: BNC (`0191`, vía `bncClient.js`), Mercantil (`0105`), BDV (`0102`), Banesco (`0134`), Bancamiga (`0172`) y endpoint `CUSTOM`. Soporta modos `MANUAL`, `SIMULATED` y `BANK_API` (con firma `HMAC-SHA256` o `DataCypher` BNC). |
| `server/bncClient.js` | Cliente oficial completo de **BNC ESolutions API v4.1 (0191)** en Node.js nativo (`crypto`): cifrado `DataCypher` (`PBKDF2-SHA1` 1000 iter + salt oficial + `AES-256-CBC` en `UTF-16LE` + `SHA-256`), autenticación diaria `LogOn` con caché de `WorkingKey` hasta medianoche (UTC-4), auto-renovación transparente ante `RWK`, validación inteligente (`ValidateP2P` → `Validate` → `ValidateExistence`), saldos (`FullBalance`), movimientos (`History`), tasa BCV (`ExchangeRates`), bancos (`Banks`), cobro `SendC2P` y QR `GenerateP2PQr`. |
| `server/bncPush.js` | Receptor oficial **BNC NotificationPush V2.0** con ambientes separados de certificación (**DEV** y **PROD**), soporte de Ping inicial (`200 OK`), autenticación dual (`x-api-key` y `JWT` con login en texto plano), respuesta inmediata `HTTP 200 OK`, procesamiento asíncrono post-200 (`setImmediate`), validación estricta de esquemas `P2P`/`TRF`/`DEP` y deduplicación atómica (`UNIQUE dedup_key`) contra reintentos del banco. |
| `server/whatsappValidator.js` | Validador de pagos directo por **WhatsApp sin necesidad de Dashboard ni página web**: permite afiliar negocios con números autorizados (`owner_whatsapp_phones`), recibir alertas BNC Push al instante y ejecutar comandos directos (`validar`, `aprobar`, `rechazar`, `pendientes`, `saldo`, `movimientos`, `tasa`, `ayuda`). |
| `server/mailer.js` | Servicio de correos HTML con `nodemailer` (SMTP). Envía 3 plantillas con marca SINKR∞: alerta de cuota agotada (`sendQuotaExhaustedEmail`), aviso de fin de demo 7 días (`sendTrialExpiredEmail`) y reporte semanal personalizado con mensajes restantes (`sendWeeklyUsageReportEmail`). |

### Frontend — Páginas HTML
| Archivo | Propósito |
| :--- | :--- |
| `index.html` | Portada principal de SINKR∞ con logo SVG luminoso (`assets/sinkroo-logo-dark.svg`), video showcase en el Hero (`assets/sinkroo-hero.mp4`) con controles de pausa/sonido, carrusel de beneficios, módulos y guía en 3 pasos. |
| `planes.html` | Estructura oficial de costos directamente editable en HTML: **Estándar** ($35 base + $15/$25/$45), **Pro** ($60 base + $29/$39/$65) y **Gold** ($120 base + $49/$59/$89) para 500 / 1.500 / 15.000 mensajes IA + conversión automática en Bs a tasa BCV en vivo. |
| `chatbot.html` | Consola interactiva de demostración del asistente **Max** y portal de credenciales API/WhatsApp para clientes con sesión o `X-API-Key`. |
| `api-studio.html` | Centro técnico para desarrolladores/integradores: conexión de endpoints, visor OpenAPI `.json`, registro de `X-API-Key` y fragmentos `cURL` / `JavaScript fetch`. |
| `login.html` | Inicio de sesión y registro con confirmación obligatoria de contraseña, botones "ojito" SVG, selector de plan/paquete de mensajes e inicio automático de demo gratuita de 7 días. |
| `dashboard.html` | Consola privada del cliente: interruptor ON/OFF del bot, **contador de mensajes IA + aviso de bloqueo de demo 7 días**, **Centro de Alertas de Pago en Vivo** (notificaciones dentro y fuera del navegador + botón *Aprobar y Descontar Stock*), vinculación WhatsApp por QR/código, carga de inventario (Excel/PDF/CSV/JSON), probador en vivo, API bancaria y cambio de contraseña. |
| `admin.html` | Consola exclusiva para rol `SUPERADMIN`: KPIs globales, gráficas SVG de consumo API vs Chatbot por empresa y tendencia de 7 días, formularios separados para crear **Usuario Común** y **Superusuario**, configuración bancaria global, botón de envío de reportes semanales, directorio multi-tenant (sin plan para admins, selector de plan/límite para usuarios comunes) y auditoría. |
| `fundadores.html` | Página del equipo fundador (Fidel Pereira, Jesús Romero y José Davalillo) con pop-ups y WhatsApp directo. **Actualmente oculta del menú público** mediante interruptor en `config.js`. |

### Frontend — Scripts, Estilos y Assets
| Archivo | Responsabilidad |
| :--- | :--- |
| `config.js` | Configuración central (`window.SINKROO_CONFIG` / `window.CHEKEA_CONFIG`): marca, interruptor `showFoundersInMenu`, datos de WhatsApp y Pago Móvil, precios/rangos de planes, equipo fundador y configuración de API Studio. |
| `layout.js` | Inyecta dinámicamente cabecera (menú público vs menú privado de workspace), selector de idioma `ES | EN`, pie de página, botones flotantes, modales (Pasarela Pago Móvil, WhatsApp, Fundadores, Acceso API Key) y botones SVG de visibilidad de contraseñas (`enhancePasswordToggles`). |
| `i18n.js` | Motor de traducción instantánea Español (`es`) ↔ Inglés (`en`) sin recargar la página, con `MutationObserver` y persistencia en `localStorage` (`sinkroo_lang_v1`). |
| `app.js` | Lógica de páginas públicas: tasa BCV automática (`/api/rates/bcv`), selector de paquetes de mensajes, cálculo de totales en Pago Móvil, flujo conversacional local de Max, controles del video Hero y API Studio. |
| `dashboard.js` | Lógica de `login.html` y `dashboard.html`: autenticación JWT, aislamiento de rol `USER`, carga de Excel/PDF/CSV/JSON, Stream SSE (`/api/payments/alerts/stream`), timbre sonoro Web Audio, alertas flotantes, notificaciones nativas del SO vía `sw-alerts.js` y aprobación/rechazo de pagos con actualización de stock en vivo. |
| `admin.js` | Lógica de `admin.html`: guardia de ruta `SUPERADMIN`, renderizado de gráficas SVG, gestión de usuarios/superusuarios, límites de mensajes, reseteo de contadores, activación de cuentas pagadas, exportación CSV y reportes semanales. |
| `sw-alerts.js` | Service Worker ligero para mostrar notificaciones nativas del sistema operativo fuera del navegador y enfocar el Dashboard al hacer clic. |
| `styles.css` | Hoja de estilos responsiva (escritorio y móvil con modales tipo hoja iOS). |
| `assets/` | Logos SVG (`sinkroo-icon.svg`, `sinkroo-logo.svg`, `sinkroo-logo-dark.svg`), video del Hero (`sinkroo-hero.mp4`) e imágenes JPG. |

### Base de Datos y Despliegue
| Archivo | Propósito |
| :--- | :--- |
| `db/init_clients.sql` | Script SQL de referencia para tablas adicionales en Neon (además `server/server.js` ejecuta `ensureSchemaAndSeed()` automáticamente al arrancar). |
| `Dockerfile` & `.dockerignore` | Imagen ligera `node:20-bookworm-slim` con `git` y `ca-certificates` para Railway (sin Chromium). |
| `railway.json` | Configuración de despliegue de Railway con healthcheck en `/api/health`. |
| `.github/workflows/pages.yml` & `.nojekyll` | Despliegue automático del frontend estático en GitHub Pages. |

---

## 3. Esquema de Base de Datos (Neon PostgreSQL)

1. **`tenants`**: empresas registradas (`id`, `name`, `email`, `plan`, `webhook_secret`, `whatsapp_enabled`, `whatsapp_phone`, `bot_signature`).
2. **`branches`**: almacenes/sucursales por tenant (`Almacén Principal` creado automáticamente).
3. **`products`**: catálogo por empresa (`sku`, `name`, `active_ingredient`, `laboratory`, `presentation`, `base_price`, `is_active`, `tenant_id`).
4. **`stocks`**: existencias oficiales (`product_id`, `branch_id`, `quantity`, `min_qty`).
5. **`web_clients`**: cuentas web y control comercial:
   - Identidad y seguridad: `email`, `password_hash` (`scrypt`), `role` (`USER` | `SUPERADMIN`), `is_active`, `api_key`.
   - Plan y cuotas: `plan_tier` (`ESTANDAR` | `PRO` | `GOLD` | `ADMIN`), `payment_status` (`TRIAL` | `PAID` | `ADMIN`), `message_limit` (`500` | `1500` | `15000` | `0`), `messages_used`, `billing_cycle_start`.
   - Demo y notificaciones: `trial_ends_at` (+7 días al registrarse), `quota_alert_sent_at`, `trial_alert_sent_at`, `last_weekly_report_at`.
6. **`pending_payments`**: cola de pagos por validar en vivo (`order_code`, `customer_name`, `customer_phone`, `product_id`, `product_name`, `sku`, `quantity`, `amount_usd`, `amount_bs`, `reference`, `origin_bank`, `status` [`PENDING`|`APPROVED`|`REJECTED`], `stock_deducted`, `validated_by`, `validated_at`).
7. **`bank_integrations`**: configuración bancaria por comercio (`scope='TENANT'`) o global (`scope='GLOBAL'`), incluyendo `account_number` (20 dígitos BNC), `account_rif` (`ClientID` BNC), `api_key` (`ClientGUID`) y `api_secret` (`MasterKey`).
8. **`usage_metrics`**: registro de consumo (`API_CALL`, `CHATBOT_MSG`, `BANK_VERIFY`, `tokens_used`, `latency_ms`) usado en las gráficas del Superadmin.
9. **`operation_logs`**: auditoría de acciones críticas (creación de usuarios, cambios de clave, pagos aprobados con descuento de stock, alertas enviadas por correo).

---

## 4. Referencia de Endpoints (API REST + SSE)

### Públicos
| Método | Ruta | Descripción |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Estado del servidor, Neon DB, WhatsApp Bot, motor IA dual y SMTP. |
| `GET` | `/api/rates/bcv` | Tasa oficial del dólar BCV desde Cotizave con caché de 1 hora. |
| `GET` | `/api/inventory/template.xlsx` | Descarga plantilla Excel (`.xlsx`) lista para subir inventario. |
| `GET` | `/api/bank/providers` | Catálogo de bancos venezolanos soportados. |
| `POST` | `/api/auth/register` | Registro de cliente con demo gratis de 7 días y `messageLimit`. |
| `POST` | `/api/auth/login` | Inicio de sesión con verificación `scrypt` y emisión de JWT. |

### Protegidos — Cliente (`Bearer JWT` o `X-API-Key`)
| Método | Ruta | Descripción |
| :--- | :--- | :--- |
| `GET` | `/api/auth/me` | Perfil del cliente, uso de mensajes, días de demo y estadísticas. |
| `PUT` | `/api/auth/change-password` | Cambio de contraseña cifrada con `scrypt`. |
| `POST` | `/api/payments/confirm` | Registra Pago Móvil de suscripción, desbloquea cuenta y reinicia contador de mensajes. |
| `POST` | `/api/account/send-weekly-report` | Envía el reporte semanal personalizado al correo del cliente. |
| `GET` | `/api/inventory` | Lista el inventario del comercio. |
| `POST` | `/api/inventory` | Agrega o actualiza un producto individual (invalida caché RAM). |
| `POST` | `/api/inventory/bulk` y `/api/v1/stock/import` | Carga masiva por CSV o JSON. |
| `POST` | `/api/inventory/upload-file` | Carga directa de archivos **Excel (`.xlsx`/`.xls`), PDF (`.pdf`), CSV o JSON** en Base64. |
| `DELETE` | `/api/inventory/:productId` | Desactiva un producto del inventario. |
| `GET` | `/api/payments/alerts/stream?token=JWT` | Stream **SSE en tiempo real** que empuja eventos `new_payment` y `payment_updated` al Dashboard. |
| `GET` | `/api/payments/pending` | Lista pagos pendientes y recientes del comercio. |
| `POST` | `/api/payments/pending` | Registra un Pago Móvil pendiente y dispara alertas dentro y fuera de la página. |
| `POST` | `/api/payments/pending/:id/approve` | Aprueba el pago en transacción atómica (`FOR UPDATE`), descuenta el stock oficial y notifica por WhatsApp. |
| `POST` | `/api/payments/pending/:id/reject` | Rechaza el pago manteniendo el stock intacto. |
| `GET` / `POST` | `/api/bot/status`, `/api/bot/toggle`, `/api/bot/restart`, `/api/bot/pairing-code`, `/api/bot/chat` | Control completo del Bot de WhatsApp y probador de chat con inventario real. |
| `PUT` | `/api/bot/settings` | Personaliza nombre del bot, negocio, horario y delivery. |
| `GET` / `PUT` / `POST` | `/api/bank/config`, `/api/bank/verify-payment` | Configuración y prueba de API Bancaria del comercio. |
| `GET` / `POST` | `/api/bnc/test`, `/api/bnc/balance`, `/api/bnc/history`, `/api/bnc/rates`, `/api/bnc/banks`, `/api/bnc/c2p` | Operaciones nativas del Banco Nacional de Crédito (BNC 0191): prueba `LogOn + Saldo`, saldos, movimientos (últimos 3 días), tasas BCV, catálogo de bancos y cobro C2P. |
| `POST` / `ALL` | `/api/bnc/push/auth`, `/api/bnc/push/notifications`, `/api/bnc/push/dev/auth`, `/api/bnc/push/dev/notifications`, `/api/bnc/push/tenant/:tenantId/notifications` | Webhooks oficiales **BNC NotificationPush V2.0** (DEV y PROD) con Ping, auth `x-api-key` / `JWT`, respuesta inmediata `200 OK` y conciliación/deduplicación post-200. |
| `GET` / `POST` | `/api/bnc/push/logs`, `/api/bnc/push/generate-key`, `/api/bnc/push/simulate-dev` | Historial Push DEV/PROD, rotación de `x-api-key` Push por negocio y simulador seguro DEV. |
| `GET` / `PUT` | `/api/admin/tenants/:tenantId/bank` | Afilia directamente la API bancaria, BNC Push V2.0 y teléfonos WhatsApp de caja a un negocio específico (Superadmin). |
| `POST` / `GET` | `/api/v1/chatbot/message`, `/api/v1/chatbot/conversations`, `/api/v1/chatbot/rate/:queryId`, `/api/v1/chatbot/api-keys/generate` | API pública SaaS para integraciones externas y ERP. |

### Exclusivos Superadmin (`requireSuperadmin`)
| Método | Ruta | Descripción |
| :--- | :--- | :--- |
| `GET` | `/api/admin/overview` | Métricas globales, gráficas de consumo por empresa, tendencia 7 días y auditoría. |
| `POST` | `/api/admin/users` | Crea cuentas `USER` (con plan y paquete de mensajes) o `SUPERADMIN` (sin plan). |
| `PATCH` | `/api/admin/users/:id` | Cambia rol, plan, `messageLimit`, `resetUsage`, `extendTrialDays`, estado de pago/bot o clave. |
| `POST` | `/api/admin/users/:id/rotate-key` | Rota criptográficamente la `X-API-Key` de una empresa. |
| `DELETE` | `/api/admin/users/:id` | Elimina una cuenta y su tenant en cascada. |
| `PUT` | `/api/admin/bank-global` | Configura la API bancaria global para cobros de la plataforma. |
| `POST` | `/api/admin/send-weekly-reports` | Dispara el envío de reportes semanales personalizados por correo a todos los clientes activos. |

---

## 5. Variables de Entorno (`.env` / Railway Variables)

| Variable | Uso |
| :--- | :--- |
| `PORT` | Puerto HTTP del servidor (en Railway: `3000`). |
| `DATABASE_URL` | Cadena de conexión a Neon PostgreSQL (`sslmode=require`). |
| `JWT_SECRET` | Secreto para firmar sesiones JWT y derivar `X-API-Key`. |
| `COTIZAVE_API_KEY` / `COTIZAVE_API_URL` | Credencial de Cotizave para tasa oficial BCV (caché 1 hora). |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Clave de Google AI Studio (modelo principal `gemini-flash-lite-latest`). |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | Clave de OpenRouter usada como respaldo automático (Plan B). |
| `AI_PRIMARY_PROVIDER` / `AI_MAX_CONCURRENT` | Proveedor inicial (`gemini` o `openrouter`) y límite de concurrencia (`25`). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | Datos SMTP (Gmail App Password, Brevo, Resend, Zoho) para enviar correos de alerta de límite y reporte semanal. |
| `APP_PUBLIC_URL` | URL pública de Railway incluida en los botones de los correos. |
| `BNC_API_URL`, `BNC_CLIENT_GUID`, `BNC_MASTER_KEY`, `BNC_CLIENT_ID`, `BNC_ACCOUNT_NUMBER`, `BNC_ACCOUNT_PHONE`, `BNC_TEST_OPERATION` | Credenciales oficiales de **BNC ESolutions API v4.1 (0191)**. Pueden cargarse como variables globales en Railway/local o por comercio desde el Dashboard/Admin. |
| `WHATSAPP_ENABLED`, `WHATSAPP_SESSION_PATH` | Activa el motor Baileys y define la carpeta de sesión. |

---

## 6. Guías Rápidas de Operación

### A. Cómo volver a mostrar el botón de "Fundadores"
La página `fundadores.html` sigue intacta con las fotos, perfiles y números de WhatsApp directos de Fidel Pereira (`+58 412 1701431`), Jesús Romero (`+58 412 5467532`) y José Davalillo.

1. **Para mostrarlo al instante en el menú principal (escritorio y móvil) y en el pie de página de TODAS las páginas:**
   Abre `config.js` y cambia la línea:
   ```js
   showFoundersInMenu: false
   ```
   a:
   ```js
   showFoundersInMenu: true
   ```
2. *(Opcional)* Si también quieres volver a mostrar una tarjeta hacia `fundadores.html` dentro de `index.html`, `planes.html` o `chatbot.html`, solo agrega un enlace `<a href="fundadores.html">Equipo Fundador ›</a>` en el bloque `.hub-grid` o `.page-nav-strip`.

### B. Cómo cambiar los precios o rangos de mensajes
1. Abre `planes.html` y edita directamente los valores en cada tarjeta `<article data-plan-card="...">` (tanto el texto visible como los atributos `data-setup-usd`, `data-tier-500`, `data-tier-1500` y `data-tier-15000`).
2. Actualiza los mismos números en `config.js` dentro del arreglo `plans` para que la pasarela de Pago Móvil cobre exactamente el mismo monto.

### C. Cómo activar la validación automática bancaria (BNC 0191 u otro banco)
1. Entra a `admin.html` (global) o `dashboard.html` (por comercio) → tarjeta **API Bancaria**.
2. Selecciona **Banco Nacional de Crédito (BNC - 0191)** (se rellenará automáticamente `https://servicios.bncenlinea.com:16500` o pega la URL de Producción cuando BNC te pase a vivo) y cambia el modo a **`BANK_API`**.
3. Introduce las credenciales entregadas por BNC: `ClientGUID` (API Key), `MasterKey` (Client Secret), `RIF / C.I.` (`ClientID`), tu **Número de Cuenta BNC de 20 dígitos** y teléfono Pago Móvil, y guarda.
4. Pulsa **Probar BNC (LogOn + Saldo)** para confirmar que `LogOn` emite tu `WorkingKey` diaria y lee tu saldo; luego pulsa **Probar validación Ref #849201**. Desde ese momento, cada Pago Móvil recibido en WhatsApp se valida en tiempo real contra BNC y descuenta el stock oficial automáticamente.
