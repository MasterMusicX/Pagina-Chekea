# SINKR∞ — Automatización y Verificación al Momento

Plataforma web multipágina + Bot IA en WhatsApp (Baileys) + Motor IA resiliente (Google Gemini + OpenRouter + respaldo local) + Panel Cliente (inventario Excel/PDF/CSV/JSON, alertas de pago en tiempo real dentro y fuera del navegador con descuento oficial de stock, demo 7 días y contador de mensajes) + Panel Superadmin con analíticas SVG y adaptador de API Bancaria.

> **Documentación técnica completa:** lee [DOCUMENTACION.md](./DOCUMENTACION.md) para ver la arquitectura detallada, tabla por tabla de Neon PostgreSQL, todos los endpoints REST/SSE y guías de operación (incluyendo cómo volver a mostrar el botón de **Fundadores**).

---

## Arranque local rápido

1. Instala dependencias (Node 18+ recomendado; Railway usa Node 20 en `Dockerfile`):
   ```bash
   npm install
   ```
2. Crea tu archivo `.env` a partir de `.env.example` y configura tus variables (`DATABASE_URL`, `JWT_SECRET`, `COTIZAVE_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, y opcionalmente `SMTP_*`).
3. Inicia el servidor:
   ```bash
   npm start
   ```
4. Abre `http://localhost:3000`.

---

## Despliegue en Railway

1. Sube tus cambios a GitHub (`git push`).
2. Railway construye automáticamente el `Dockerfile` (`node:20-bookworm-slim`), verifica `/api/health` y expone la web + API + WhatsApp Bot en el puerto `3000`.
3. Asegúrate de tener configuradas en **Railway → Variables**:
   - `DATABASE_URL`, `JWT_SECRET`, `COTIZAVE_API_KEY`, `GEMINI_API_KEY`, `GEMINI_MODEL=gemini-flash-lite-latest`, `AI_PRIMARY_PROVIDER=gemini`, `OPENROUTER_API_KEY`.
   - Para correos automáticos (alertas de límite y reporte semanal): `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `APP_PUBLIC_URL`.

---

## Reactivar el botón de Fundadores

En `config.js`, cambia una sola línea:

```js
showFoundersInMenu: true
```

Con eso el enlace **Fundadores** reaparece automáticamente en el menú superior (escritorio y móvil) y en el pie de página de toda la web.
