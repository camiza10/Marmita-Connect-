import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { manageQrConnection } from "@/lib/whatsapp.functions";
import { Button } from "./ui/button";

export function WhatsAppQr({
  companyId,
  linked,
}: {
  companyId: string;
  linked: boolean;
}) {
  const manage = useServerFn(manageQrConnection);
  const client = useQueryClient();
  const [pairing, setPairing] = useState(false);
  const key = ["whatsapp_qr", companyId];
  const action = useMutation({
    mutationFn: (data: "connect" | "disconnect") => manage({ data }),
    onMutate: async () => {
      await client.cancelQueries({ queryKey: key });
    },
    onSuccess: async (result) => {
      setPairing(result.state === "pairing" || result.state === "pending");
      client.setQueryData(key, result);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["company"] }),
        client.invalidateQueries({ queryKey: ["whatsapp_connection"] }),
      ]);
    },
  });
  const query = useQuery({
    queryKey: key,
    enabled: (linked || pairing) && !action.isPending,
    queryFn: async () => {
      const result = await manage({ data: pairing ? "refresh" : "status" });
      if (result.state === "connected" && pairing) {
        setPairing(false);
        void client.invalidateQueries({ queryKey: ["whatsapp_connection"] });
        void client.invalidateQueries({ queryKey: ["company"] });
      }
      return result;
    },
    refetchInterval: pairing ? 5000 : 20000,
    retry: false,
    gcTime: 0,
  });
  const current = query.data;
  const connected = !query.error && current?.state === "connected";
  const error = action.error ?? query.error;
  return (
    <div className="space-y-3">
      <p aria-live="polite" className="text-sm">
        {error
          ? error.message
          : connected
            ? "WhatsApp conectado · " + current.phone
            : pairing
              ? "No WhatsApp Business, abra Aparelhos conectados e toque em Conectar um aparelho."
              : linked
                ? "Consulte a conexão ou reconecte o aparelho."
                : "Conecte o WhatsApp Business da sua marmitaria."}
      </p>
      {pairing && !error && current?.qr && (
        <img
          className="size-60 max-w-full bg-white p-2"
          src={current.qr}
          alt="QR Code para conectar o WhatsApp Business"
        />
      )}
      <div className="flex flex-wrap gap-2">
        {!connected && (
          <Button
            disabled={action.isPending}
            onClick={() => action.mutate("connect")}
          >
            {action.isPending
              ? "Aguarde…"
              : linked || pairing
                ? "Reconectar WhatsApp"
                : "Conectar WhatsApp"}
          </Button>
        )}
        {(linked || pairing) && (
          <Button
            variant="outline"
            disabled={action.isPending}
            onClick={() => action.mutate("disconnect")}
          >
            Desconectar
          </Button>
        )}
      </div>
    </div>
  );
}
