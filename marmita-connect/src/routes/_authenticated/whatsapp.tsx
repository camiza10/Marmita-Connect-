import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { WhatsAppConnection } from "@/components/WhatsAppConnection";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateCompanyPrices } from "@/lib/company.functions";
import { useCompany } from "@/lib/queries";
import { isWhatsAppQueueBlocked } from "@/lib/whatsapp.functions";

export const Route = createFileRoute("/_authenticated/whatsapp")({
  head: () => ({ meta: [{ title: "WhatsApp · Verde&Mesa" }] }),
  loader: () => isWhatsAppQueueBlocked(),
  component: WhatsApp,
});

function WhatsApp() {
  const queueBlocked = Route.useLoaderData();
  const { data: company } = useCompany();
  const qc = useQueryClient();
  const savePricesFn = useServerFn(updateCompanyPrices);
  const [priceP, setPriceP] = useState<string | null>(null);
  const [priceM, setPriceM] = useState<string | null>(null);
  const [priceG, setPriceG] = useState<string | null>(null);

  useEffect(() => {
    if (!company) return;
    setPriceP((prev) => (prev === null ? String(company.price_p ?? 19) : prev));
    setPriceM((prev) =>
      prev === null ? String(company.price_m ?? company.price_p ?? 19.5) : prev,
    );
    setPriceG((prev) => (prev === null ? String(company.price_g ?? 20) : prev));
  }, [company]);

  async function savePrices() {
    if (!company) return;
    const rawP = (priceP ?? String(company.price_p ?? ""))
      .trim()
      .replace(",", ".");
    const rawM = (priceM ?? String(company.price_m ?? company.price_p ?? ""))
      .trim()
      .replace(",", ".");
    const rawG = (priceG ?? String(company.price_g ?? ""))
      .trim()
      .replace(",", ".");
    const p = Number(rawP);
    const m = Number(rawM);
    const g = Number(rawG);
    if (
      !rawP ||
      !rawM ||
      !rawG ||
      !Number.isFinite(p) ||
      p < 0 ||
      !Number.isFinite(m) ||
      m < 0 ||
      !Number.isFinite(g) ||
      g < 0
    ) {
      toast.error("Informe preços válidos para P, M e G.");
      return;
    }
    try {
      await savePricesFn({ data: { priceP: p, priceM: m, priceG: g } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      const errMsg = /Permissão administrativa|42501/i.test(msg)
        ? "Permissão administrativa necessária para alterar os preços da empresa."
        : msg || "Permissão administrativa necessária para salvar os preços.";
      toast.error(errMsg);
      return;
    }

    toast.success("Preços atualizados");
    qc.invalidateQueries({ queryKey: ["company"] });
  }

  return (
    <div className="space-y-5 px-4 pt-5 pb-8">
      <WhatsAppConnection companyId={company?.id} queueBlocked={queueBlocked} />
      <fieldset className="panel min-w-0 p-4" disabled={queueBlocked}>
        <h1 className="font-display text-xl">Tabela de preços</h1>
        <p className="mt-1 text-[12px] text-muted-foreground">
          O valor de cada venda é calculado pelo sistema com estes preços — a IA
          nunca calcula dinheiro, e pedidos antigos mantêm o valor da data em
          que foram criados.
        </p>
        <div className="mt-3 grid grid-cols-3 gap-2.5">
          <div className="space-y-1.5">
            <Label htmlFor="price-p">Marmita P</Label>
            <Input
              id="price-p"
              type="number"
              step="0.01"
              min="0"
              inputMode="decimal"
              value={priceP ?? ""}
              onChange={(e) => setPriceP(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="price-m">Marmita M</Label>
            <Input
              id="price-m"
              type="number"
              step="0.01"
              min="0"
              inputMode="decimal"
              value={priceM ?? ""}
              onChange={(e) => setPriceM(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="price-g">Marmita G</Label>
            <Input
              id="price-g"
              type="number"
              step="0.01"
              min="0"
              inputMode="decimal"
              value={priceG ?? ""}
              onChange={(e) => setPriceG(e.target.value)}
            />
          </div>
        </div>
        <Button
          className="mt-3 w-full"
          variant="secondary"
          onClick={savePrices}
        >
          Salvar preços
        </Button>
      </fieldset>
    </div>
  );
}
