import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/pedidos")({
  beforeLoad: () => {
    throw redirect({ to: "/painel", replace: true });
  },
});
