/**
 * ============================================================================
 * SINKR∞ — SERVICE WORKER DE NOTIFICACIONES DEL SISTEMA (FUERA DE LA PÁGINA)
 * ============================================================================
 * Permite mostrar alertas nativas del sistema operativo (Windows, Linux, macOS
 * y Android) cuando entra un nuevo Pago Móvil por validar, incluso si el usuario
 * está en otra pestaña, Excel o WhatsApp Web.
 *
 * Al hacer clic sobre la notificación, enfoca automáticamente la pestaña del
 * Dashboard (`dashboard.html`) para aprobar el pago y descontar el stock oficial.
 */
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/dashboard.html";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (let i = 0; i < clientList.length; i++) {
        const client = clientList[i];
        if (client.url.includes("dashboard.html") && "focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
