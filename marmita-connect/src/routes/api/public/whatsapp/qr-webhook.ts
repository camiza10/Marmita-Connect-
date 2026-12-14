import { createFileRoute } from "@tanstack/react-router";

// Resposta permanente para instalações antigas que ainda apontem para esta URL.
export function retiredWebhook() {
  return new Response(null, { status: 410, headers: { "Cache-Control": "no-store" } });
}

export const Route = createFileRoute("/api/public/whatsapp/qr-webhook")({
  server: { handlers: { GET: retiredWebhook, POST: retiredWebhook } },
});
