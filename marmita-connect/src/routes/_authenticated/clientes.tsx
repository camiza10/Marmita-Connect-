import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/clientes")({
  beforeLoad: () => {
    throw redirect({ to: "/fiado", replace: true });
  },
});
