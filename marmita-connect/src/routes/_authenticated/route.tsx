import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";
import { AppShell } from "@/components/AppShell";
import { useCompany, useRealtimeDashboardSync } from "@/lib/queries";

function AuthenticatedLayout() {
  const { data: company } = useCompany();
  useRealtimeDashboardSync(company?.id);
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    // Aguarda a inicialização da sessão local / callback OAuth na URL antes de validar o usuário
    await supabase.auth.getSession();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) throw redirect({ to: "/" });
    return { user: data.user };
  },
  component: AuthenticatedLayout,
});
