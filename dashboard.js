/**
 * ============================================================================
 * CKEKEA — LÓGICA DE LOGIN, REGISTRO Y DASHBOARD PRIVADO DE CLIENTE
 * ============================================================================
 * Conecta login.html y dashboard.html con server/server.js (Neon PostgreSQL)
 * y el motor independiente de WhatsApp Bot embebido.
 */

(function () {
  "use strict";

  const AUTH_TOKEN_KEY = "ckekea_auth_jwt_v1";
  const AUTH_USER_KEY = "ckekea_auth_user_v1";
  const page = (document.body.getAttribute("data-page") || "").toLowerCase();

  function getApiOrigin() {
    const cfg = window.CHEKEA_CONFIG && window.CHEKEA_CONFIG.platform;
    const savedOverride = localStorage.getItem("ckekea_platform_api_url");
    if (savedOverride) return savedOverride;
    if (window.location.protocol === "http:" || window.location.protocol === "https:") {
      if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") {
        return window.location.origin;
      }
      if (!window.location.hostname.endsWith("github.io")) {
        return window.location.origin;
      }
    }
    return (cfg && cfg.apiBaseUrl) || "http://localhost:3000";
  }

  function getToken() {
    return localStorage.getItem(AUTH_TOKEN_KEY) || "";
  }

  function saveAuth(token, client) {
    localStorage.setItem(AUTH_TOKEN_KEY, token);
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(client));
    // Sincronizar también con el portal desbloqueado de app.js
    try {
      localStorage.setItem(
        "ckekea_active_client_access_v3",
        JSON.stringify({
          tenantId: client.tenantId,
          role: client.role || "USER",
          customerName: (client.businessName || client.fullName || "").replace(/ckekea|chekea/gi, "SINKR∞"),
          customerEmail: client.email,
          customerPhone: client.whatsappPhone || client.phone || "",
          businessType: client.businessType || "RETAIL",
          planId: client.role === "SUPERADMIN" ? "admin" : (client.planTier || "PRO").toLowerCase(),
          planEnum: client.planTier === "ESTANDAR" ? "LITE" : "PRO",
          clientBotPlan: client.role === "SUPERADMIN" ? "ADMIN" : client.planTier || "PRO",
          planName: client.role === "SUPERADMIN" ? "ADMIN" : client.planTier || "PRO",
          apiKey: client.apiKey,
          unlockedAt: new Date().toISOString()
        })
      );
    } catch {
      // silencioso
    }
  }

  function clearAuth() {
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(AUTH_USER_KEY);
  }

  function esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("is-visible");
    setTimeout(() => el.classList.remove("is-visible"), 3400);
  }

  async function apiRequest(path, options) {
    const url = `${getApiOrigin().replace(/\/+$/, "")}${path}`;
    const opts = Object.assign({ method: "GET", headers: {} }, options || {});
    opts.headers = Object.assign({ "Content-Type": "application/json" }, opts.headers);
    const token = getToken();
    if (token) opts.headers.Authorization = `Bearer ${token}`;

    const res = await fetch(url, opts);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && page === "dashboard") {
        clearAuth();
        window.location.href = "login.html";
      }
      throw new Error((json && json.error) || `Error HTTP ${res.status}`);
    }
    return json;
  }

  // ==========================================================================
  // PÁGINA LOGIN / REGISTRO (login.html)
  // ==========================================================================
  function initLoginPage() {
    if (getToken()) {
      window.location.href = "dashboard.html";
      return;
    }

    const alertBox = document.getElementById("authAlert");
    const showAlert = (msg, isSuccess) => {
      if (!alertBox) return;
      alertBox.hidden = false;
      alertBox.className = `auth-alert ${isSuccess ? "auth-alert--ok" : "auth-alert--err"}`;
      alertBox.textContent = msg;
    };

    const switchTab = (tabName) => {
      document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
        if (btn.classList.contains("auth-tab")) {
          const active = btn.dataset.authTab === tabName;
          btn.classList.toggle("is-active", active);
          btn.setAttribute("aria-selected", String(active));
        }
      });
      document.querySelectorAll("[data-auth-panel]").forEach((panel) => {
        panel.classList.toggle("is-active", panel.dataset.authPanel === tabName);
      });
      if (alertBox) alertBox.hidden = true;
    };

    document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.authTab));
    });

    if (window.location.hash === "#register") switchTab("register");

    // Configuración rápida del origen API cuando se despliega en GitHub Pages
    const originInput = document.getElementById("platformApiOriginInput");
    const saveOriginBtn = document.getElementById("savePlatformOriginBtn");
    if (originInput) originInput.value = getApiOrigin();
    if (saveOriginBtn && originInput) {
      saveOriginBtn.addEventListener("click", () => {
        const val = originInput.value.trim().replace(/\/+$/, "");
        if (val) {
          localStorage.setItem("ckekea_platform_api_url", val);
          showAlert("URL del servidor API guardada: " + val, true);
        } else {
          localStorage.removeItem("ckekea_platform_api_url");
          showAlert("URL del servidor restablecida al valor por defecto.", true);
        }
      });
    }

    const loginForm = document.getElementById("loginForm");
    if (loginForm) {
      loginForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = document.getElementById("loginSubmitBtn");
        btn.disabled = true;
        btn.textContent = "Verificando credenciales...";
        try {
          const data = await apiRequest("/api/auth/login", {
            method: "POST",
            body: JSON.stringify({
              email: document.getElementById("loginEmail").value.trim(),
              password: document.getElementById("loginPassword").value
            })
          });
          saveAuth(data.token, data.client);
          showAlert("Sesión iniciada correctamente. Redirigiendo...", true);
          window.location.href = data.client && data.client.role === "SUPERADMIN" ? "admin.html" : "dashboard.html";
        } catch (err) {
          showAlert(err.message + " (Verifica que el servidor backend esté activo)", false);
        } finally {
          btn.disabled = false;
          btn.textContent = "Entrar a mi Dashboard";
        }
      });
    }

    const regForm = document.getElementById("registerForm");
    if (regForm) {
      regForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const password = document.getElementById("regPassword").value;
        const confirmPassword = document.getElementById("regPasswordConfirm").value;
        if (password !== confirmPassword) {
          showAlert("Las contraseñas no coinciden. Verifica ambos campos.", false);
          return;
        }
        const btn = document.getElementById("registerSubmitBtn");
        btn.disabled = true;
        btn.textContent = "Creando cuenta en Neon PostgreSQL...";
        try {
          const data = await apiRequest("/api/auth/register", {
            method: "POST",
            body: JSON.stringify({
              fullName: document.getElementById("regFullName").value.trim(),
              businessName: document.getElementById("regBusinessName").value.trim(),
              businessType: document.getElementById("regBusinessType").value,
              planTier: document.getElementById("regPlanTier").value,
              messageLimit: Number((document.getElementById("regMessageLimit") && document.getElementById("regMessageLimit").value) || 500),
              email: document.getElementById("regEmail").value.trim(),
              phone: document.getElementById("regPhone").value.trim(),
              password,
              confirmPassword
            })
          });
          saveAuth(data.token, data.client);
          showAlert("Cuenta creada con contraseña cifrada. Entrando a tu Dashboard...", true);
          window.location.href = "dashboard.html";
        } catch (err) {
          showAlert(err.message, false);
        } finally {
          btn.disabled = false;
          btn.textContent = "Crear cuenta y abrir Dashboard";
        }
      });
    }
  }

  // ==========================================================================
  // PÁGINA DASHBOARD PRIVADO (dashboard.html)
  // ==========================================================================
  function initDashboardPage() {
    if (!getToken()) {
      window.location.href = "login.html";
      return;
    }

    let currentClient = null;
    let inventoryItems = [];

    function renderBotPower(enabled) {
      const badge = document.getElementById("dashBotStateBadge");
      const btn = document.getElementById("dashBotToggleBtn");
      const txt = document.getElementById("dashBotToggleText");
      if (badge) {
        badge.className = `dash-pill dash-pill--bot ${enabled ? "is-on" : "is-off"}`;
        badge.textContent = enabled ? "● Bot ENCENDIDO" : "● Bot APAGADO";
      }
      if (btn) {
        btn.classList.toggle("is-on", enabled);
        btn.classList.toggle("is-off", !enabled);
      }
      if (txt) txt.textContent = enabled ? "Apagar Bot" : "Encender Bot";
    }

    function renderQuotaCard(client) {
      const card = document.getElementById("dashQuotaCard");
      const lockBanner = document.getElementById("dashTrialLockBanner");
      const headline = document.getElementById("dashQuotaHeadline");
      const sub = document.getElementById("dashQuotaSub");
      const bar = document.getElementById("dashQuotaBarFill");
      const trialPill = document.getElementById("dashTrialCountdownPill");
      const upgBtn = document.getElementById("dashQuotaUpgradeBtn");
      if (!card) return;

      const isAdmin = client.role === "SUPERADMIN";
      const used = Number(client.messagesUsed || 0);
      const limit = Number(client.messageLimit || 500);

      if (isAdmin) {
        if (lockBanner) lockBanner.hidden = true;
        if (trialPill) trialPill.hidden = true;
        if (upgBtn) upgBtn.hidden = true;
        if (headline) headline.textContent = `${used.toLocaleString("es-VE")} mensajes procesados (Ilimitado · Admin)`;
        if (sub) sub.textContent = "Cuenta Superadmin sin límite de mensajes ni vencimiento de demo · Doble motor IA (OpenRouter + Gemini) activo.";
        if (bar) {
          bar.style.width = "100%";
          bar.style.background = "linear-gradient(90deg,#0e95e8,#2ad8c6)";
        }
        return;
      }

      const remaining = Math.max(0, limit - used);
      const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
      if (headline) {
        headline.textContent = `${used.toLocaleString("es-VE")} / ${limit.toLocaleString("es-VE")} mensajes utilizados (${pct}%)`;
      }
      if (sub) {
        sub.textContent =
          remaining === 0
            ? `Has agotado tus ${limit.toLocaleString("es-VE")} mensajes. Enviamos una alerta a ${client.email}. Amplía tu paquete para reactivar el bot.`
            : `Te quedan ${remaining.toLocaleString("es-VE")} mensajes disponibles · Reporte semanal automático a ${client.email}.`;
      }
      if (bar) {
        bar.style.width = `${pct}%`;
        bar.style.background = pct >= 95 ? "#dc2626" : pct >= 75 ? "#f59e0b" : "#0071e3";
      }
      if (upgBtn) upgBtn.hidden = false;

      if (trialPill) {
        if (client.paymentStatus === "TRIAL" && client.trialDaysLeft !== null && typeof client.trialDaysLeft !== "undefined") {
          trialPill.hidden = false;
          trialPill.textContent = client.trialExpired
            ? "Demo vencida (Bloqueado)"
            : `Demo gratis: ${client.trialDaysLeft} día(s) restante(s)`;
        } else {
          trialPill.hidden = true;
        }
      }

      if (lockBanner) {
        lockBanner.hidden = !client.trialExpired;
      }
      // Si la demo de 7 días venció, deshabilitar botones operativos en pantalla hasta que active plan
      if (client.trialExpired) {
        ["dashBotToggleBtn", "dashRestartBotBtn", "dashRestartWaInlineBtn", "invBrowseBtn"].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.disabled = true;
        });
      }
    }

    function hydrateClientUI(client, stats) {
      currentClient = client;
      const isAdmin = client.role === "SUPERADMIN";
      const cleanBiz = String(client.businessName || "").replace(/ckekea|chekea/gi, "SINKR∞");
      document.getElementById("dashBusinessTitle").textContent = `${cleanBiz} — Panel de Control`;
      document.getElementById("dashUserSubtitle").textContent = `Hola, ${client.fullName} (${client.email})`;

      const planBadge = document.getElementById("dashPlanBadge");
      const payBadge = document.getElementById("dashPayBadge");
      const superBtn = document.getElementById("dashSuperadminBtn");
      const upgradeBtn = document.getElementById("dashUpgradePlanBtn");

      if (isAdmin) {
        if (planBadge) planBadge.textContent = "ACCESO ADMIN";
        if (payBadge) payBadge.hidden = true;
        if (superBtn) superBtn.hidden = false;
        if (upgradeBtn) upgradeBtn.hidden = true;
      } else {
        if (planBadge) planBadge.textContent = `PLAN ${client.planTier}`;
        if (payBadge) {
          payBadge.hidden = false;
          payBadge.textContent =
            client.paymentStatus === "PAID"
              ? `PAGADO (Ref ${client.paymentReference || "Verificado"})`
              : client.trialExpired
                ? "DEMO VENCIDA"
                : `DEMO 7 DÍAS (${client.trialDaysLeft != null ? client.trialDaysLeft + "d" : "Activa"})`;
        }
        if (superBtn) superBtn.hidden = true;
        if (upgradeBtn) upgradeBtn.hidden = false;
        document.querySelectorAll('a[href="admin.html"]').forEach((el) => el.remove());
      }

      renderQuotaCard(client);

      document.getElementById("kpiApiKeyPreview").textContent = `${client.apiKey.slice(0, 14)}•••${client.apiKey.slice(-4)}`;
      document.getElementById("dashTestBotTitle").textContent = `Probar a ${client.botName || "Max"} con tu Inventario`;

      if (stats) {
        document.getElementById("kpiInvCount").textContent = String(stats.totalProducts || 0);
        document.getElementById("kpiInvUnits").textContent = String(stats.totalUnits || 0);
      }

      document.getElementById("setBotName").value = client.botName || "Max";
      document.getElementById("setBusinessName").value = client.businessName || "";
      document.getElementById("setBusinessType").value = client.businessType || "RETAIL";
      document.getElementById("setWhatsappPhone").value = client.whatsappPhone || "";
      document.getElementById("setHours").value = client.businessHours || "";
      document.getElementById("setDelivery").value = client.deliveryInfo || "";
      document.getElementById("dashPairingPhone").value = client.whatsappPhone || "";

      renderBotPower(Boolean(client.botEnabled));
    }

    async function loadProfile() {
      const data = await apiRequest("/api/auth/me");
      saveAuth(getToken(), data.client);
      hydrateClientUI(data.client, data.stats);
    }

    async function loadBotLiveStatus(silent) {
      try {
        const res = await apiRequest("/api/bot/status");
        const d = res.data;
        renderBotPower(Boolean(d.botEnabled));
        document.getElementById("kpiWaStatus").textContent = d.waStatus || "READY";
        document.getElementById("kpiRailwaySync").textContent = d.lastError
          ? d.lastError.slice(0, 48)
          : "Motor WhatsApp Independiente";

        const qrImg = document.getElementById("dashQrImg");
        const qrHolder = document.getElementById("dashQrPlaceholder");
        if (d.qrBase64 && d.waStatus !== "READY") {
          qrImg.src = d.qrBase64;
          qrImg.hidden = false;
          qrHolder.hidden = true;
        } else if (d.waStatus === "READY") {
          qrImg.hidden = true;
          qrHolder.hidden = false;
          qrHolder.innerHTML = `<strong>WhatsApp Conectado</strong><p>Tu bot está vinculado y listo para responder.</p>`;
        } else {
          qrImg.hidden = true;
          qrHolder.hidden = false;
          qrHolder.innerHTML = `<strong>Estado: ${esc(d.waStatus)}</strong><p>Abre el Panel Completo en Railway o solicita código de vinculación.</p>`;
        }
        if (!silent) toast("Estado del Bot y WhatsApp actualizado");
      } catch (err) {
        if (!silent) toast("Error consultando bot: " + err.message);
      }
    }

    function renderInventoryTable(filterText) {
      const tbody = document.getElementById("invTableBody");
      if (!tbody) return;
      const q = String(filterText || "").toLowerCase().trim();
      const filtered = q
        ? inventoryItems.filter(
            (i) =>
              i.name.toLowerCase().includes(q) ||
              i.sku.toLowerCase().includes(q) ||
              String(i.activeIngredient || "").toLowerCase().includes(q)
          )
        : inventoryItems;

      document.getElementById("kpiInvCount").textContent = String(inventoryItems.length);
      const totalUnits = inventoryItems.reduce((acc, i) => acc + (Number(i.quantity) || 0), 0);
      document.getElementById("kpiInvUnits").textContent = String(totalUnits);

      // Poblar selector de productos en el formulario rápido de pagos pendientes
      const mpSelect = document.getElementById("mpProductSelect");
      if (mpSelect) {
        const prev = mpSelect.value;
        mpSelect.innerHTML =
          `<option value="">Selecciona producto del inventario...</option>` +
          inventoryItems
            .map(
              (item) =>
                `<option value="${esc(item.id)}" data-price="${Number(item.price)}">${esc(item.name)} — $${Number(item.price).toFixed(2)} (Stock: ${item.quantity})</option>`
            )
            .join("");
        if (prev) mpSelect.value = prev;
      }

      if (!filtered.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:26px;color:#6e6e73;">Aún no tienes productos cargados. Sube un CSV/JSON o agrega tu primer producto arriba.</td></tr>`;
        return;
      }

      tbody.innerHTML = filtered
        .map(
          (item) => `
          <tr>
            <td><code>${esc(item.sku)}</code></td>
            <td><strong>${esc(item.name)}</strong><br /><small style="color:#6e6e73;">${esc(item.presentation)}</small></td>
            <td>${esc(item.activeIngredient)}</td>
            <td><strong>$${Number(item.price).toFixed(2)}</strong></td>
            <td>${item.quantity > 0 ? `<span class="status-pill status-pill--active">${item.quantity}</span>` : `<span class="status-pill status-pill--revoked">0</span>`}</td>
            <td><button type="button" class="btn btn--ghost-dark btn--xs" data-del-prod="${esc(item.id)}">Quitar</button></td>
          </tr>
        `
        )
        .join("");
    }

    async function loadInventory() {
      const res = await apiRequest("/api/inventory");
      inventoryItems = res.items || [];
      renderInventoryTable(document.getElementById("invSearchInput").value);
    }

    function appendTestMsg(text, sender, meta) {
      const box = document.getElementById("dashTestChatMessages");
      if (!box) return;
      const div = document.createElement("div");
      div.className = `chat-msg chat-msg--${sender}`;
      const htmlText = esc(text)
        .replace(/\*([^*]+)\*/g, "<strong>$1</strong>")
        .replace(/\n/g, "<br />");
      div.innerHTML = `${htmlText}<span class="chat-msg__meta">${esc(meta || (sender === "user" ? "Tú" : "Tu Bot"))}</span>`;
      box.appendChild(div);
      box.scrollTop = box.scrollHeight;
    }

    async function sendTestBotMessage(msg) {
      const clean = msg.trim();
      if (!clean) return;
      appendTestMsg(clean, "user", "Cliente de prueba");
      try {
        const res = await apiRequest("/api/bot/chat", {
          method: "POST",
          body: JSON.stringify({ message: clean })
        });
        appendTestMsg(res.reply, "bot", res.source || "Tu Bot");
        if (currentClient && res.usage) {
          currentClient.messagesUsed = res.usage.messagesUsed;
          renderQuotaCard(currentClient);
        }
      } catch (err) {
        appendTestMsg("Error probando el bot: " + err.message, "bot", "Sistema");
      }
    }

    // Toggle Encender / Apagar Bot a voluntad
    document.getElementById("dashBotToggleBtn").addEventListener("click", async () => {
      if (!currentClient) return;
      const nextState = !currentClient.botEnabled;
      try {
        const res = await apiRequest("/api/bot/toggle", {
          method: "POST",
          body: JSON.stringify({ active: nextState })
        });
        currentClient.botEnabled = res.botEnabled;
        renderBotPower(res.botEnabled);
        toast(res.botEnabled ? "Bot ENCENDIDO (motor independiente activo)" : "Bot APAGADO (en pausa)");
      } catch (err) {
        toast("Error cambiando estado del Bot: " + err.message);
      }
    });

    document.getElementById("dashRefreshBotBtn").addEventListener("click", () => loadBotLiveStatus(false));

    const handleRestartWa = async () => {
      toast("Reiniciando motor WhatsApp y generando QR...");
      try {
        await apiRequest("/api/bot/restart", { method: "POST", body: "{}" });
        setTimeout(() => loadBotLiveStatus(false), 1800);
      } catch (err) {
        toast("Error reiniciando WhatsApp: " + err.message);
      }
    };
    const restartBtn1 = document.getElementById("dashRestartBotBtn");
    const restartBtn2 = document.getElementById("dashRestartWaInlineBtn");
    if (restartBtn1) restartBtn1.addEventListener("click", handleRestartWa);
    if (restartBtn2) restartBtn2.addEventListener("click", handleRestartWa);

    const weeklyBtn = document.getElementById("dashSendWeeklyReportBtn");
    if (weeklyBtn) {
      weeklyBtn.addEventListener("click", async () => {
        try {
          const res = await apiRequest("/api/account/send-weekly-report", { method: "POST", body: "{}" });
          toast(res.message || "Reporte semanal procesado");
        } catch (err) {
          toast("Error enviando reporte: " + err.message);
        }
      });
    }

    document.getElementById("dashCopyApiKeyBtn").addEventListener("click", () => {
      if (!currentClient) return;
      navigator.clipboard.writeText(currentClient.apiKey).then(() => toast("X-API-Key copiada al portapapeles"));
    });

    document.getElementById("dashLogoutBtn").addEventListener("click", () => {
      clearAuth();
      window.location.href = "login.html";
    });

    // Pairing code WhatsApp
    document.getElementById("dashPairingForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const out = document.getElementById("dashPairingOut");
      out.hidden = false;
      out.textContent = "Solicitando código de vinculación a Railway...";
      try {
        const res = await apiRequest("/api/bot/pairing-code", {
          method: "POST",
          body: JSON.stringify({ phone: document.getElementById("dashPairingPhone").value })
        });
        out.textContent = `Código WhatsApp: ${JSON.stringify(res.data)}`;
      } catch (err) {
        out.textContent = err.message;
      }
    });

    // Guardar configuración del negocio
    document.getElementById("dashBotSettingsForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiRequest("/api/bot/settings", {
          method: "PUT",
          body: JSON.stringify({
            botName: document.getElementById("setBotName").value,
            businessName: document.getElementById("setBusinessName").value,
            businessType: document.getElementById("setBusinessType").value,
            whatsappPhone: document.getElementById("setWhatsappPhone").value,
            businessHours: document.getElementById("setHours").value,
            deliveryInfo: document.getElementById("setDelivery").value
          })
        });
        saveAuth(getToken(), res.client);
        hydrateClientUI(res.client);
        toast("Configuración guardada en Neon PostgreSQL");
      } catch (err) {
        toast("Error guardando configuración: " + err.message);
      }
    });

    // Descargar plantilla CSV
    document.getElementById("downloadCsvTemplateBtn").addEventListener("click", () => {
      const sample = [
        "sku,nombre,precio,stock,categoria,presentacion,marca",
        "PRO-001,Acetaminofen 500mg,2.50,45,ANALGESICO,Caja x 10 tabletas,Genfar",
        "PRO-002,Vitamina C 1000mg,6.80,30,VITAMINAS,Frasco x 30 tabletas,Now",
        "PRO-003,Termometro Digital Infrarrojo,18.00,12,EQUIPOS,Unidad,Omron"
      ].join("\n");
      const blob = new Blob([sample], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "plantilla-inventario-sinkroo.csv";
      a.click();
      URL.revokeObjectURL(url);
      toast("Plantilla CSV descargada");
    });

    // Descargar .env.client-bot
    document.getElementById("dashDownloadEnvBtn").addEventListener("click", () => {
      if (!currentClient) return;
      const env = [
        `CLIENT_PLAN=${currentClient.planTier}`,
        `CLIENT_BOT_NAME=${currentClient.botName || "Max"}`,
        `CLIENT_BUSINESS_NAME="${currentClient.businessName}"`,
        `CLIENT_BUSINESS_RUBRO="${currentClient.businessType}"`,
        `CLIENT_TENANT_ID=${currentClient.tenantId}`,
        `CLIENT_TENANT_EMAIL=${currentClient.email}`,
        `CLIENT_OWNER_PHONE=${currentClient.whatsappPhone || ""}`,
        `# X-API-Key: ${currentClient.apiKey}`
      ].join("\n");
      const blob = new Blob([env], { type: "text/plain" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = ".env.client-bot";
      a.click();
      URL.revokeObjectURL(url);
      toast("Archivo .env.client-bot descargado");
    });

    // Subir archivo CSV o JSON de inventario
    const invInput = document.getElementById("invFileInput");
    const invDrop = document.getElementById("invDropzone");
    document.getElementById("invBrowseBtn").addEventListener("click", () => invInput.click());

    function readFileAsBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("No se pudo leer el archivo seleccionado."));
        reader.readAsDataURL(file);
      });
    }

    async function handleInvFile(file) {
      if (!file) return;
      const lower = file.name.toLowerCase();
      try {
        if (lower.endsWith(".xlsx") || lower.endsWith(".xls") || lower.endsWith(".pdf")) {
          toast(`Procesando ${lower.endsWith(".pdf") ? "PDF" : "Excel"} (${file.name})...`);
          const fileBase64 = await readFileAsBase64(file);
          const res = await apiRequest("/api/inventory/upload-file", {
            method: "POST",
            body: JSON.stringify({
              filename: file.name,
              mimeType: file.type || "",
              fileBase64
            })
          });
          toast(res.message || `${res.imported} productos importados`);
          await loadInventory();
          return;
        }

        const text = await file.text();
        let payload;
        if (lower.endsWith(".json")) {
          const parsed = JSON.parse(text);
          payload = { items: Array.isArray(parsed) ? parsed : parsed.items || [] };
        } else {
          payload = { csvText: text };
        }
        const res = await apiRequest("/api/inventory/bulk", {
          method: "POST",
          body: JSON.stringify(payload)
        });
        toast(res.message || `${res.imported} productos importados`);
        await loadInventory();
      } catch (err) {
        toast("Error importando archivo: " + err.message);
      } finally {
        if (invInput) invInput.value = "";
      }
    }

    invInput.addEventListener("change", (e) => handleInvFile(e.target.files[0]));
    ["dragenter", "dragover"].forEach((ev) =>
      invDrop.addEventListener(ev, (e) => {
        e.preventDefault();
        invDrop.classList.add("is-dragover");
      })
    );
    ["dragleave", "drop"].forEach((ev) =>
      invDrop.addEventListener(ev, (e) => {
        e.preventDefault();
        invDrop.classList.remove("is-dragover");
      })
    );
    invDrop.addEventListener("drop", (e) => handleInvFile(e.dataTransfer.files[0]));

    // Agregar producto individual
    document.getElementById("addProductForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiRequest("/api/inventory", {
          method: "POST",
          body: JSON.stringify({
            sku: document.getElementById("prodSku").value.trim(),
            name: document.getElementById("prodName").value.trim(),
            price: Number(document.getElementById("prodPrice").value),
            quantity: parseInt(document.getElementById("prodQty").value, 10),
            activeIngredient: document.getElementById("prodCategory").value.trim() || "GENERAL",
            presentation: document.getElementById("prodPresentation").value.trim() || "Unidad"
          })
        });
        e.target.reset();
        toast("Producto guardado en Neon y asimilado por el Bot");
        await loadInventory();
      } catch (err) {
        toast("Error guardando producto: " + err.message);
      }
    });

    // Buscar y borrar productos
    document.getElementById("invSearchInput").addEventListener("input", (e) => renderInventoryTable(e.target.value));
    document.getElementById("invTableBody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-del-prod]");
      if (!btn) return;
      try {
        await apiRequest(`/api/inventory/${encodeURIComponent(btn.dataset.delProd)}`, { method: "DELETE" });
        toast("Producto retirado del inventario");
        await loadInventory();
      } catch (err) {
        toast("Error eliminando producto: " + err.message);
      }
    });

    // Probador de Chat con Inventario
    document.getElementById("dashTestChatForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = document.getElementById("dashTestChatInput");
      sendTestBotMessage(inp.value);
      inp.value = "";
    });
    document.querySelectorAll(".dash-test-chip").forEach((c) => {
      c.addEventListener("click", () => sendTestBotMessage(c.dataset.testMsg));
    });
    document.getElementById("dashClearTestChat").addEventListener("click", () => {
      document.getElementById("dashTestChatMessages").innerHTML = "";
      appendTestMsg("¡Listo! Pregúntame por cualquier producto que hayas cargado arriba para comprobar que ya lo asimilé.", "bot", "Tu Bot");
    });

    function renderDashPushInfo(c) {
      const box = document.getElementById("dashBncPushInfo");
      if (!box || !c || !c.pushEndpoints) return;
      const ep = c.pushEndpoints;
      box.innerHTML =
        `<strong>DEV:</strong> <code>${escapeHtml(ep.devWebhookUrl)}</code><br />` +
        `<strong>PROD:</strong> <code>${escapeHtml(ep.tenantWebhookUrl || ep.prodWebhookUrl)}</code><br />` +
        `<strong>x-api-key:</strong> <code>${escapeHtml(c.pushApiKeyMasked || "Sin generar aún")}</code>`;
    }

    // Cargar y guardar API Bancaria del comercio
    async function loadBankConfig() {
      try {
        const res = await apiRequest("/api/bank/config");
        const c = res.config;
        if (!c) return;
        document.getElementById("uBankProvider").value = c.provider || "BNC";
        document.getElementById("uBankMode").value = c.verificationMode || "MANUAL";
        document.getElementById("uBankUrl").value = c.apiBaseUrl || "";
        if (document.getElementById("uBankAccount")) document.getElementById("uBankAccount").value = c.accountNumber || "";
        if (document.getElementById("uBankRif")) document.getElementById("uBankRif").value = c.accountRif || "";
        if (document.getElementById("uBankOwnerPhones")) document.getElementById("uBankOwnerPhones").value = c.ownerWhatsappPhones || "";
        document.getElementById("dashBankBadge").textContent = `${c.provider || "BNC"} · ${c.verificationMode || "MANUAL"}`;
        renderDashPushInfo(c);
      } catch {
        // silencioso
      }
    }

    const uProviderSel = document.getElementById("uBankProvider");
    if (uProviderSel) {
      uProviderSel.addEventListener("change", () => {
        const urlEl = document.getElementById("uBankUrl");
        if (uProviderSel.value === "BNC" && urlEl && !urlEl.value.trim()) {
          urlEl.value = "https://servicios.bncenlinea.com:16500";
        }
      });
    }

    const bankForm = document.getElementById("dashBankConfigForm");
    if (bankForm) {
      bankForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const res = await apiRequest("/api/bank/config", {
            method: "PUT",
            body: JSON.stringify({
              provider: document.getElementById("uBankProvider").value,
              verificationMode: document.getElementById("uBankMode").value,
              apiBaseUrl: document.getElementById("uBankUrl").value.trim(),
              apiKey: document.getElementById("uBankKey").value.trim(),
              clientSecret: document.getElementById("uBankSecret").value.trim(),
              accountNumber: (document.getElementById("uBankAccount") && document.getElementById("uBankAccount").value.trim()) || "",
              accountRif: (document.getElementById("uBankRif") && document.getElementById("uBankRif").value.trim()) || "",
              ownerWhatsappPhones: (document.getElementById("uBankOwnerPhones") && document.getElementById("uBankOwnerPhones").value.trim()) || "",
              whatsappAutoNotify: true,
              autoApprove: true
            })
          });
          document.getElementById("uBankKey").value = "";
          document.getElementById("uBankSecret").value = "";
          document.getElementById("dashBankBadge").textContent = `${res.config.provider} · ${res.config.verificationMode}`;
          renderDashPushInfo(res.config);
          toast("API Bancaria y Validador WhatsApp guardados en Neon DB");
        } catch (err) {
          toast("Error guardando API Bancaria: " + err.message);
        }
      });
    }

    const genPushKeyBtn = document.getElementById("dashGenPushKeyBtn");
    if (genPushKeyBtn) {
      genPushKeyBtn.addEventListener("click", async () => {
        const out = document.getElementById("dashBankTestOut");
        out.hidden = false;
        out.textContent = "Generando x-api-key para BNC NotificationPush V2.0...";
        try {
          const res = await apiRequest("/api/bnc/push/generate-key", { method: "POST", body: "{}" });
          out.textContent = JSON.stringify(res, null, 2);
          await loadBankConfig();
          toast("Nueva x-api-key Push generada. Cópiala del cuadro inferior.");
        } catch (err) {
          out.textContent = err.message;
        }
      });
    }

    const simPushDevBtn = document.getElementById("dashSimPushDevBtn");
    if (simPushDevBtn) {
      simPushDevBtn.addEventListener("click", async () => {
        const out = document.getElementById("dashBankTestOut");
        out.hidden = false;
        out.textContent = "Simulando notificación BNC NotificationPush V2.0 (DEV)...";
        try {
          const res = await apiRequest("/api/bnc/push/simulate-dev", { method: "POST", body: "{}" });
          out.textContent = JSON.stringify(res, null, 2);
          toast("Push DEV validado y registrado en Neon DB");
        } catch (err) {
          out.textContent = err.message;
        }
      });
    }

    const testBncBtn = document.getElementById("dashTestBncBtn");
    if (testBncBtn) {
      testBncBtn.addEventListener("click", async () => {
        const out = document.getElementById("dashBankTestOut");
        out.hidden = false;
        out.textContent = "Conectando con BNC (Auth/LogOn + Tasa BCV + Saldo)...";
        try {
          const res = await apiRequest("/api/bnc/test", { method: "POST", body: "{}" });
          out.textContent = JSON.stringify(res, null, 2);
        } catch (err) {
          out.textContent = err.message;
        }
      });
    }

    const testBankBtn = document.getElementById("dashTestBankBtn");
    if (testBankBtn) {
      testBankBtn.addEventListener("click", async () => {
        const out = document.getElementById("dashBankTestOut");
        out.hidden = false;
        out.textContent = "Ejecutando prueba de conciliación bancaria...";
        try {
          const res = await apiRequest("/api/bank/verify-payment", {
            method: "POST",
            body: JSON.stringify({ reference: "849201", amountUsd: 49, amountBs: 2572.5, payerPhone: "04141234567" })
          });
          out.textContent = JSON.stringify(res.data, null, 2);
        } catch (err) {
          out.textContent = err.message;
        }
      });
    }

    // Cambio de contraseña desde el dashboard de usuario
    const changePassForm = document.getElementById("dashChangePasswordForm");
    if (changePassForm) {
      changePassForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const newPassword = document.getElementById("newPassInput").value;
        const confirmNewPassword = document.getElementById("confirmNewPassInput").value;
        if (newPassword !== confirmNewPassword) {
          toast("La nueva contraseña y su confirmación no coinciden");
          return;
        }
        try {
          await apiRequest("/api/auth/change-password", {
            method: "PUT",
            body: JSON.stringify({
              currentPassword: document.getElementById("curPassInput").value,
              newPassword,
              confirmNewPassword
            })
          });
          changePassForm.reset();
          toast("Contraseña actualizada correctamente con cifrado scrypt");
        } catch (err) {
          toast("Error cambiando contraseña: " + err.message);
        }
      });
    }

    // ========================================================================
    // ALERTAS DE PAGO EN VIVO (DENTRO Y FUERA DE LA PÁGINA) + DESCUENTO STOCK
    // ========================================================================
    let pendingPayments = [];
    let alertSoundEnabled = localStorage.getItem("sinkroo_alert_sound_v1") !== "0";
    let swRegistration = null;
    const seenPaymentIds = new Set();
    const basePageTitle = document.title;

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("sw-alerts.js")
        .then((reg) => {
          swRegistration = reg;
        })
        .catch(() => {});
    }

    function playPaymentChime() {
      if (!alertSoundEnabled) return;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;
        const notes = [880, 1174.66]; // A5 -> D6 timbre agradable de caja
        notes.forEach((freq, i) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(freq, now + i * 0.12);
          gain.gain.setValueAtTime(0.001, now + i * 0.12);
          gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.12 + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.35);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + i * 0.12);
          osc.stop(now + i * 0.12 + 0.38);
        });
      } catch {
        // silencioso si el navegador bloquea audio sin gesto previo
      }
    }

    function updateOsNotifyButton() {
      const btn = document.getElementById("enableOsNotifyBtn");
      if (!btn) return;
      if (!("Notification" in window)) {
        btn.textContent = "Notificaciones no soportadas";
        btn.disabled = true;
        return;
      }
      if (Notification.permission === "granted") {
        btn.textContent = "Alertas del Sistema: ACTIVAS ✓";
        btn.classList.remove("btn--primary");
        btn.classList.add("btn--secondary");
      } else if (Notification.permission === "denied") {
        btn.textContent = "Permiso bloqueado en navegador";
      } else {
        btn.textContent = "Activar Alertas Fuera de la Página";
      }
    }

    function updateSoundButton() {
      const btn = document.getElementById("toggleAlertSoundBtn");
      if (btn) btn.textContent = alertSoundEnabled ? "Sonido: ON" : "Sonido: OFF";
    }

    function showOsPaymentNotification(payment) {
      if (!("Notification" in window) || Notification.permission !== "granted") return;
      const bsTxt = Number(payment.amountBs || 0).toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const title = `SINKR∞ · Pago por Validar (#${payment.reference})`;
      const options = {
        body: `${payment.customerName} — ${payment.quantity}x ${payment.productName} · $${Number(payment.amountUsd).toFixed(2)} (Bs. ${bsTxt}). Haz clic para aprobar y descontar stock.`,
        icon: "assets/sinkroo-icon.svg",
        badge: "assets/sinkroo-icon.svg",
        tag: `sinkroo-pay-${payment.id}`,
        requireInteraction: true,
        data: { url: "/dashboard.html#paymentAlertsSection", paymentId: payment.id }
      };
      if (swRegistration && typeof swRegistration.showNotification === "function") {
        swRegistration.showNotification(title, options).catch(() => {
          try {
            const n = new Notification(title, options);
            n.onclick = () => {
              window.focus();
              n.close();
            };
          } catch {}
        });
      } else {
        try {
          const n = new Notification(title, options);
          n.onclick = () => {
            window.focus();
            n.close();
          };
        } catch {}
      }
    }

    function showInAppPaymentPopup(payment) {
      const stack = document.getElementById("paymentAlertStack");
      if (!stack) return;
      const existing = stack.querySelector(`[data-popup-pay="${payment.id}"]`);
      if (existing) return;

      const bsTxt = Number(payment.amountBs || 0).toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const card = document.createElement("div");
      card.className = "payment-alert-popup";
      card.setAttribute("data-popup-pay", payment.id);
      card.innerHTML = `
        <div class="payment-alert-popup__head">
          <span class="payment-alert-popup__tag"><i class="alert-pulse-dot"></i> NUEVO PAGO POR VALIDAR</span>
          <button type="button" class="payment-alert-popup__close" data-dismiss-popup="${esc(payment.id)}" aria-label="Minimizar">×</button>
        </div>
        <div class="payment-alert-popup__body">
          <strong>Ref #${esc(payment.reference)} · $${Number(payment.amountUsd).toFixed(2)} USD</strong>
          <span>≈ Bs. ${esc(bsTxt)} · ${esc(payment.originBank)}</span>
          <p>${esc(payment.customerName)} — <strong>${payment.quantity}x ${esc(payment.productName)}</strong></p>
        </div>
        <div class="payment-alert-popup__actions">
          <button type="button" class="btn btn--primary btn--xs" data-approve-pay="${esc(payment.id)}">✓ Aprobar y Descontar Stock</button>
          <button type="button" class="btn btn--ghost-dark btn--xs" data-reject-pay="${esc(payment.id)}">✕ Rechazar</button>
        </div>
      `;
      stack.prepend(card);
    }

    function removeInAppPopup(paymentId) {
      const el = document.querySelector(`[data-popup-pay="${paymentId}"]`);
      if (el) el.remove();
    }

    function renderPendingPaymentsList() {
      const list = document.getElementById("pendingPaymentsList");
      const badge = document.getElementById("pendingPayCountBadge");
      const pendingOnly = pendingPayments.filter((p) => p.status === "PENDING");

      if (badge) {
        badge.textContent = `${pendingOnly.length} pendiente${pendingOnly.length === 1 ? "" : "s"}`;
        badge.style.background = pendingOnly.length > 0 ? "rgba(245, 158, 11, 0.2)" : "";
        badge.style.color = pendingOnly.length > 0 ? "#b45309" : "";
      }
      document.title = pendingOnly.length > 0 ? `(${pendingOnly.length}) Pago por Validar — SINKR∞` : basePageTitle;

      if (!list) return;
      if (!pendingPayments.length) {
        list.innerHTML = `<p class="payment-queue-empty">Sin pagos pendientes por validar en este momento. Cuando un cliente envíe una referencia al bot aparecerá aquí con alerta sonora y notificación.</p>`;
        return;
      }

      list.innerHTML = pendingPayments
        .slice(0, 15)
        .map((p) => {
          const bsTxt = Number(p.amountBs || 0).toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          const isPending = p.status === "PENDING";
          const statusBadge =
            p.status === "APPROVED"
              ? `<span class="status-pill status-pill--active">${p.stockDeducted ? "Aprobado · Stock Descontado" : "Aprobado"}</span>`
              : p.status === "REJECTED"
                ? `<span class="status-pill status-pill--revoked">Rechazado</span>`
                : `<span class="dash-pill" style="background:rgba(245,158,11,0.18);color:#b45309;">PENDIENTE</span>`;

          return `
            <div class="payment-row ${isPending ? "payment-row--pending" : ""}">
              <div class="payment-row__info">
                <div class="payment-row__top">
                  <strong>${esc(p.orderCode)} · Ref #${esc(p.reference)}</strong>
                  ${statusBadge}
                </div>
                <div class="payment-row__meta">
                  <span><strong>${p.quantity}x ${esc(p.productName)}</strong>${p.sku ? ` (SKU: ${esc(p.sku)})` : ""}</span>
                  <span>Cliente: ${esc(p.customerName)}${p.customerPhone ? ` (${esc(p.customerPhone)})` : ""}</span>
                  <span>Monto: <strong>$${Number(p.amountUsd).toFixed(2)} USD</strong> (Bs. ${esc(bsTxt)}) · ${esc(p.originBank)}</span>
                </div>
              </div>
              <div class="payment-row__actions">
                ${
                  isPending
                    ? `<button type="button" class="btn btn--primary btn--xs" data-approve-pay="${esc(p.id)}">✓ Aprobar y Descontar Stock</button>
                       <button type="button" class="btn btn--ghost-dark btn--xs" data-reject-pay="${esc(p.id)}">✕ Rechazar</button>`
                    : `<small style="color:#6e6e73;">${p.validatedAt ? new Date(p.validatedAt).toLocaleString("es-VE") : ""}</small>`
                }
              </div>
            </div>
          `;
        })
        .join("");
    }

    function notifyIncomingPayment(payment) {
      if (!payment || !payment.id || payment.status !== "PENDING") return;
      if (seenPaymentIds.has(payment.id)) return;
      seenPaymentIds.add(payment.id);
      playPaymentChime();
      showInAppPaymentPopup(payment);
      showOsPaymentNotification(payment);
    }

    async function loadPendingPayments(isInitialLoad) {
      try {
        const res = await apiRequest("/api/payments/pending");
        const items = res.items || [];
        pendingPayments = items;
        items.forEach((p) => {
          if (isInitialLoad) {
            seenPaymentIds.add(p.id);
            if (p.status === "PENDING") showInAppPaymentPopup(p);
          } else if (p.status === "PENDING") {
            notifyIncomingPayment(p);
          }
        });
        renderPendingPaymentsList();
      } catch {
        // silencioso
      }
    }

    async function handlePaymentDecision(paymentId, action) {
      try {
        const res = await apiRequest(`/api/payments/pending/${encodeURIComponent(paymentId)}/${action}`, {
          method: "POST",
          body: JSON.stringify({})
        });
        removeInAppPopup(paymentId);
        toast(res.message || (action === "approve" ? "Pago aprobado y stock descontado" : "Pago rechazado"));
        await Promise.all([loadPendingPayments(true), loadInventory()]);
      } catch (err) {
        toast("Error validando pago: " + err.message);
      }
    }

    function connectPaymentAlertsStream() {
      const token = getToken();
      if (!token || typeof EventSource === "undefined") return;
      const streamUrl = `${getApiOrigin().replace(/\/+$/, "")}/api/payments/alerts/stream?token=${encodeURIComponent(token)}`;
      const es = new EventSource(streamUrl);
      es.addEventListener("new_payment", (ev) => {
        try {
          const payment = JSON.parse(ev.data);
          pendingPayments = [payment].concat(pendingPayments.filter((p) => p.id !== payment.id));
          renderPendingPaymentsList();
          notifyIncomingPayment(payment);
        } catch {}
      });
      es.addEventListener("payment_updated", (ev) => {
        try {
          const updated = JSON.parse(ev.data);
          pendingPayments = pendingPayments.map((p) => (p.id === updated.id ? updated : p));
          if (updated.status !== "PENDING") removeInAppPopup(updated.id);
          renderPendingPaymentsList();
          loadInventory().catch(() => {});
        } catch {}
      });
    }

    const osNotifyBtn = document.getElementById("enableOsNotifyBtn");
    if (osNotifyBtn) {
      osNotifyBtn.addEventListener("click", async () => {
        if (!("Notification" in window)) return;
        const perm = await Notification.requestPermission();
        updateOsNotifyButton();
        if (perm === "granted") {
          playPaymentChime();
          toast("Alertas fuera de la página activadas correctamente");
          try {
            new Notification("SINKR∞ · Alertas Activadas", {
              body: "Recibirás una alerta aquí cada vez que entre un Pago Móvil por validar.",
              icon: "assets/sinkroo-icon.svg"
            });
          } catch {}
        } else {
          toast("Debes permitir notificaciones en tu navegador para recibir alertas fuera de la página.");
        }
      });
    }

    const soundBtn = document.getElementById("toggleAlertSoundBtn");
    if (soundBtn) {
      soundBtn.addEventListener("click", () => {
        alertSoundEnabled = !alertSoundEnabled;
        localStorage.setItem("sinkroo_alert_sound_v1", alertSoundEnabled ? "1" : "0");
        updateSoundButton();
        if (alertSoundEnabled) playPaymentChime();
      });
    }

    const toggleFormBtn = document.getElementById("toggleManualPayFormBtn");
    const manualPayForm = document.getElementById("manualPendingPayForm");
    if (toggleFormBtn && manualPayForm) {
      toggleFormBtn.addEventListener("click", () => {
        manualPayForm.hidden = !manualPayForm.hidden;
      });
    }

    if (manualPayForm) {
      manualPayForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const sel = document.getElementById("mpProductSelect");
        const prodId = sel ? sel.value : "";
        const selectedOpt = sel && sel.options[sel.selectedIndex];
        const qty = Math.max(1, parseInt(document.getElementById("mpQuantity").value, 10) || 1);
        const unitPrice = selectedOpt ? Number(selectedOpt.getAttribute("data-price") || 0) : 0;
        try {
          const res = await apiRequest("/api/payments/pending", {
            method: "POST",
            body: JSON.stringify({
              customerName: document.getElementById("mpCustomerName").value.trim(),
              customerPhone: document.getElementById("mpCustomerPhone").value.trim(),
              productId: prodId || null,
              quantity: qty,
              amountUsd: unitPrice > 0 ? Number((unitPrice * qty).toFixed(2)) : 15,
              reference: document.getElementById("mpReference").value.trim(),
              originBank: document.getElementById("mpOriginBank").value.trim() || "Pago Móvil"
            })
          });
          manualPayForm.reset();
          manualPayForm.hidden = true;
          if (res.payment) {
            pendingPayments = [res.payment].concat(pendingPayments.filter((p) => p.id !== res.payment.id));
            renderPendingPaymentsList();
            notifyIncomingPayment(res.payment);
          }
        } catch (err) {
          toast("Error registrando pago: " + err.message);
        }
      });
    }

    const quickSimBtn = document.getElementById("quickSimPayBtn");
    if (quickSimBtn) {
      quickSimBtn.addEventListener("click", async () => {
        const sampleProd = inventoryItems[0] || null;
        const ref = String(Math.floor(100000 + Math.random() * 899999));
        try {
          const res = await apiRequest("/api/payments/pending", {
            method: "POST",
            body: JSON.stringify({
              customerName: "Cliente Demo WhatsApp",
              customerPhone: "",
              productId: sampleProd ? sampleProd.id : null,
              productName: sampleProd ? sampleProd.name : "Producto de Prueba",
              sku: sampleProd ? sampleProd.sku : "",
              quantity: 1,
              amountUsd: sampleProd ? Number(sampleProd.price) : 12.5,
              reference: ref,
              originBank: "Mercantil (0105)"
            })
          });
          if (res.payment) {
            pendingPayments = [res.payment].concat(pendingPayments.filter((p) => p.id !== res.payment.id));
            renderPendingPaymentsList();
            notifyIncomingPayment(res.payment);
          }
        } catch (err) {
          toast("Error simulando alerta: " + err.message);
        }
      });
    }

    document.addEventListener("click", (e) => {
      const approveBtn = e.target.closest("[data-approve-pay]");
      if (approveBtn) {
        approveBtn.disabled = true;
        handlePaymentDecision(approveBtn.dataset.approvePay, "approve");
        return;
      }
      const rejectBtn = e.target.closest("[data-reject-pay]");
      if (rejectBtn) {
        rejectBtn.disabled = true;
        handlePaymentDecision(rejectBtn.dataset.rejectPay, "reject");
        return;
      }
      const dismissBtn = e.target.closest("[data-dismiss-popup]");
      if (dismissBtn) {
        removeInAppPopup(dismissBtn.dataset.dismissPopup);
      }
    });

    updateOsNotifyButton();
    updateSoundButton();
    connectPaymentAlertsStream();
    setInterval(() => loadPendingPayments(false), 15000);

    // Carga inicial paralela
    appendTestMsg("Hola. Aquí puedes probar cómo responde tu Bot usando exactamente el inventario que subas a Neon PostgreSQL. Si escribes 'Ya pagué ref 849201', verás la alerta en pantalla al instante.", "bot", "Simulador Real");
    Promise.all([loadProfile(), loadInventory(), loadBotLiveStatus(true), loadBankConfig(), loadPendingPayments(true)]).catch((err) => {
      toast("Error cargando Dashboard: " + err.message);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (page === "login") initLoginPage();
    if (page === "dashboard") initDashboardPage();
  });
})();
