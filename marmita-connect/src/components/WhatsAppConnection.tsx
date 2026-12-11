import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useServerFn } from "@tanstack/react-start";
import { linkWhatsAppNumber, disconnectWhatsAppNumber } from "@/lib/whatsapp.functions";
import { useWhatsAppConnection } from "@/lib/queries";
import { WhatsAppQr } from "./WhatsAppQr";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type ConnectionMode = "cloud_api" | "cloud_coexistence" | "qr_bridge_inbound";

/**
 * Vincula o número do WhatsApp à empresa em modo estritamente RECEPTOR (somente leitura de entrada).
 * Suporta WhatsApp Cloud API oficial (padrão e coexistência com WhatsApp Business App) e
 * ponte opcional por instância QR Code externa (ex.: Evolution API em servidor dedicado).
 */
export function WhatsAppConnection({ companyId }: { companyId?: string | undefined }) {
  const { data: conn } = useWhatsAppConnection(companyId);
  const qc = useQueryClient();
  const [mode, setMode] = useState<ConnectionMode>("qr_bridge_inbound");
  const [phoneId, setPhoneId] = useState("");
  const [waba, setWaba] = useState("");
  const [displayPhone, setDisplayPhone] = useState("");
  const [saving, setSaving] = useState(false);
  const link = useServerFn(linkWhatsAppNumber);
  const disconnect = useServerFn(disconnectWhatsAppNumber);

  useEffect(() => {
    if (conn) {
      const savedMode = (conn.connection_mode as ConnectionMode | undefined) ?? "cloud_api";
      setMode(savedMode);
      setPhoneId(conn.phone_number_id);
      setWaba(conn.whatsapp_business_account_id);
      setDisplayPhone(conn.display_phone_number ?? "");
    }
  }, [conn]);

  async function save() {
    if (!companyId) return;
    if (mode === "qr_bridge_inbound") return;
    if (!/^\d{5,32}$/.test(phoneId.trim()) || !/^\d{5,32}$/.test(waba.trim())) {
      toast.error("Informe os IDs numéricos copiados do Meta Developers.");
      return;
    }

    setSaving(true);
    try {
      await link({
        data: {
          phoneNumberId: phoneId.trim(),
          wabaId: waba.trim(),
          connectionMode: mode,
          coexistenceEnabled: mode === "cloud_coexistence",
          displayPhoneNumber: displayPhone.trim(),
        },
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["whatsapp_connection"] }),
        qc.invalidateQueries({ queryKey: ["company"] }),
      ]);
      toast.success("Receptor WhatsApp vinculado com sucesso");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDisconnect() {
    if (!companyId) return;
    setSaving(true);
    try {
      await disconnect();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["whatsapp_connection"] }),
        qc.invalidateQueries({ queryKey: ["company"] }),
      ]);
      toast.info("Conexão WhatsApp desconectada.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Não foi possível desconectar.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section id="integracao-whatsapp" className="panel p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg">WhatsApp Receptor (Somente Entrada)</h2>
        <span className="rounded-full bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
          Sem envio automático aos clientes
        </span>
      </div>
      <p className="mt-1 text-[12px] text-muted-foreground">
        {conn?.connection_mode === "qr_bridge_inbound" ? "" : conn
          ? `Status: ${conn.status}${conn.display_phone_number ? ` (${conn.display_phone_number})` : ""}. `
          : "Não vinculado. "}
        Mensagens recebidas neste número são lidas automaticamente. Nada é enviado aos clientes.
      </p>

      <div className="mt-3 grid gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="wa-conn-mode">Modo de conexão</Label>
          <Select value={mode} onValueChange={(v) => setMode(v as ConnectionMode)}>
            <SelectTrigger id="wa-conn-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="cloud_api">WhatsApp Cloud API Oficial (Meta)</SelectItem>
              <SelectItem value="cloud_coexistence">
                Cloud API + Coexistência (WhatsApp Business App)
              </SelectItem>
              <SelectItem value="qr_bridge_inbound">
                Ponte QR Code Externa (Evolution API · somente entrada)
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        {mode === "cloud_coexistence" && (
          <p className="rounded-md bg-secondary/70 p-2.5 text-[11px] text-muted-foreground">
            Modo Coexistência: seu restaurante continua usando o WhatsApp Business App no celular e o
            Marmita Connect recebe as mensagens recebidas e ecos via Cloud API oficial da Meta.
          </p>
        )}

        {mode === "qr_bridge_inbound" ? (
          companyId && <WhatsAppQr key={companyId} companyId={companyId}
            linked={conn?.connection_mode === "qr_bridge_inbound" && conn.status !== "inativo"} />
        ) : (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="wa-phone-id">Phone Number ID</Label>
              <Input
                id="wa-phone-id"
                inputMode="numeric"
                value={phoneId}
                onChange={(e) => setPhoneId(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wa-waba-id">WhatsApp Business Account ID</Label>
              <Input
                id="wa-waba-id"
                inputMode="numeric"
                value={waba}
                onChange={(e) => setWaba(e.target.value)}
              />
            </div>
          </>
        )}
      </div>

      {mode !== "qr_bridge_inbound" && <div className="mt-3 flex gap-2">
        <Button className="flex-1" variant="secondary" onClick={save} disabled={saving}>
          {saving ? "Salvando…" : "Salvar número"}
        </Button>
        {conn?.status === "ativo" && conn.connection_mode !== "qr_bridge_inbound" && (
          <Button variant="outline" onClick={handleDisconnect} disabled={saving}>
            Desconectar
          </Button>
        )}
      </div>}
    </section>
  );
}
