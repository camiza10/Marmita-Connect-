import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  getMetaSignup,
  finishMetaSignup,
  disconnectWhatsAppNumber,
} from "@/lib/whatsapp.functions";
import { loadMetaSdk, openMetaSignup } from "@/lib/meta-signup";
import { sharedQueueMessage } from "@/lib/whatsapp-environment";
import { useWhatsAppConnection } from "@/lib/queries";

export function WhatsAppConnection({
  companyId,
  queueBlocked,
}: {
  queueBlocked: boolean;
  companyId?: string | undefined;
}) {
  const { data: connection, isError: connectionError } =
    useWhatsAppConnection(companyId);
  const queryClient = useQueryClient();
  const settings = useServerFn(getMetaSignup);
  const finish = useServerFn(finishMetaSignup);
  const disconnect = useServerFn(disconnectWhatsAppNumber);
  const signup = useQuery({
    queryKey: ["meta_signup", companyId],
    enabled: !!companyId && !queueBlocked,
    queryFn: () => settings(),
    retry: false,
  });
  const config = signup.data?.config;
  const sameOrigin =
    typeof window !== "undefined" && config?.origin === window.location.origin;
  const sdk = useQuery({
    queryKey: ["meta_sdk", config?.appId, config?.version],
    enabled: !queueBlocked && !!config && sameOrigin,
    queryFn: () => loadMetaSdk(config!.appId, config!.version),
    staleTime: Infinity,
    retry: false,
  });
  const [busy, setBusy] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => () => attempt.current?.abort(), [companyId]);
  const official =
    connection?.status === "ativo" &&
    /^\d{5,32}$/.test(connection.phone_number_id);
  const legacy =
    connection &&
    !/^\d{5,32}$/.test(connection.phone_number_id) &&
    connection.status !== "inativo";

  async function act(remove: boolean) {
    if (
      queueBlocked ||
      busy ||
      attempt.current ||
      !companyId ||
      signup.data?.companyId !== companyId
    )
      return;
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(true);
    try {
      if (remove) await disconnect();
      else {
        if (!config || !sdk.data) return;
        const grant = await openMetaSignup(
          sdk.data,
          config.configId,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        await finish({ data: { ...grant, companyId } });
      }
      await Promise.all(
        [["whatsapp_connection", companyId], ["company"]].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
      toast.success(
        remove
          ? "Vínculo desativado no Marmita Connect."
          : "Número confirmado pela Meta.",
      );
    } catch (e) {
      if (!controller.signal.aborted)
        toast.error(
          e instanceof Error ? e.message : "Falha ao atualizar a conexão.",
        );
    } finally {
      attempt.current = null;
      setBusy(false);
    }
  }

  return (
    <section id="integracao-whatsapp" className="panel space-y-3 p-4">
      <h2 className="font-display text-lg">Integração do WhatsApp Business</h2>
      {!official &&
        !legacy &&
        !connectionError &&
        companyId &&
        connection !== undefined && <p>WhatsApp desconectado.</p>}
      {official && (
        <p>
          Número vinculado à Meta ·{" "}
          {connection.display_phone_number ?? connection.phone_number_id}
        </p>
      )}
      {legacy && (
        <p>
          O vínculo anterior foi desativado. Desvincule-o para cadastrar o
          número pela Meta.
        </p>
      )}
      {queueBlocked ? (
        <p role="status">{sharedQueueMessage}</p>
      ) : connectionError ? (
        <p>Não foi possível consultar o vínculo.</p>
      ) : signup.isError ? (
        <p>{signup.error.message}</p>
      ) : signup.isPending ? (
        <p>Consultando permissões…</p>
      ) : official || legacy ? (
        <div className="flex flex-wrap gap-2">
          {official && config && sameOrigin && (
            <Button disabled={busy || !sdk.data} onClick={() => act(false)}>
              Reconectar pela Meta
            </Button>
          )}
          <Button variant="outline" disabled={busy} onClick={() => act(true)}>
            Desconectar
          </Button>
        </div>
      ) : !config ? (
        <p>
          O cadastro oficial depende da configuração do aplicativo Meta neste
          ambiente.
        </p>
      ) : !sameOrigin ? (
        <p>Abra o endereço autorizado deste ambiente para conectar o número.</p>
      ) : (
        <>
          <p>
            Continue na Meta para manter seu número no WhatsApp Business. A Meta
            oferece o QR Code quando o número é elegível.
          </p>
          {sdk.isError && <p>{sdk.error.message}</p>}
          <Button disabled={busy || !sdk.data} onClick={() => act(false)}>
            {busy
              ? "Aguardando a Meta…"
              : connection?.status === "inativo"
                ? "Reconectar pela Meta"
                : "Conectar pela Meta"}
          </Button>
        </>
      )}
    </section>
  );
}
