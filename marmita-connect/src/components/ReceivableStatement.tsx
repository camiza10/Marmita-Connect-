import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  isFiadoOrder,
  useCustomers,
  useOrders,
  usePayments,
} from "@/lib/queries";
import { brl, formatSizes, fullDate, normalizePhone } from "@/lib/format";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ReceivableContact } from "./ReceivableContact";

export function ReceivableHistorySearch({
  companyId,
  onSelect,
}: {
  companyId: string;
  onSelect: (id: string) => void;
}) {
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const results = useQuery({
    queryKey: ["customers", companyId, "history-search", search],
    enabled: search.length >= 2,
    queryFn: async () => {
      const phone = normalizePhone(search);
      const byPhone = /^[\d\s()+-]+$/.test(search);
      if (byPhone) {
        const { data, error } = await supabase.rpc(
          "find_customer_by_phone" as never,
          { _company_id: companyId, _phone: phone } as never,
        );
        if (error) throw error;
        return (data ?? []) as { id: string; name: string; phone: string }[];
      }
      const literal = search.replace(/[\\%_]/g, "\\$&");
      const { data, error } = await supabase
        .from("customers")
        .select("id,name,phone")
        .eq("company_id", companyId)
        .ilike("name", "%" + literal + "%")
        .order("name")
        .order("id")
        .limit(21);
      if (error) throw error;
      return data;
    },
  });
  return (
    <section className="panel space-y-3 p-4">
      <h2 className="font-display text-xl">Consultar histórico</h2>
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          setSearch(input.trim());
        }}
      >
        <Label htmlFor="history-contact">Nome ou telefone com DDD</Label>
        <div className="flex gap-2">
          <Input
            id="history-contact"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setSearch("");
            }}
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={input.trim().length < 2}
          >
            Buscar
          </Button>
        </div>
      </form>
      {search &&
        (results.isError ? (
          <p role="alert">Não foi possível consultar o histórico.</p>
        ) : results.isPending ? (
          <p role="status">Buscando…</p>
        ) : results.data.length === 0 ? (
          <p>Nenhum contato encontrado.</p>
        ) : (
          <ul>
            {results.data.slice(0, 20).map((c) => (
              <li key={c.id}>
                <Button variant="link" onClick={() => onSelect(c.id)}>
                  {c.name || c.phone} · {c.phone}
                </Button>
              </li>
            ))}
            {results.data.length > 20 && (
              <li>Refine a busca para encontrar outros contatos.</li>
            )}
          </ul>
        ))}
    </section>
  );
}

export function ReceivableStatement({
  companyId,
  customerId,
  balance,
  onClose,
}: {
  companyId: string;
  customerId: string;
  balance: number | undefined;
  onClose: () => void;
}) {
  const contact = useCustomers({ companyId, customerIds: [customerId] });
  const options = { companyId, customerId, pageSize: 250, maxPages: Infinity };
  const orders = useOrders({ ...options, excludeCancelled: true });
  const payments = usePayments(options);
  const customer = contact.data?.[0];
  const purchases = (orders.data ?? []).filter(isFiadoOrder);
  const sizes = purchases.reduce(
    (sum, o) => ({
      p: sum.p + (o.qty_p ?? 0),
      m: sum.m + (o.qty_m ?? 0),
      g: sum.g + (o.qty_g ?? 0),
      count:
        sum.count +
        ((o.qty_p ?? 0) + (o.qty_m ?? 0) + (o.qty_g ?? 0) || (o.quantity ?? 0)),
      value: sum.value + Math.round(Number(o.total) * 100),
    }),
    { p: 0, m: 0, g: 0, count: 0, value: 0 },
  );
  const receipts = payments.data ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            Extrato de {customer?.name || customer?.phone || "fiado"}
          </DialogTitle>
        </DialogHeader>
        {contact.isError || orders.isError || payments.isError ? (
          <p role="alert">Não foi possível carregar o extrato.</p>
        ) : contact.isPending || orders.isPending || payments.isPending ? (
          <p role="status">Carregando extrato…</p>
        ) : !customer ? (
          <p>Contato indisponível.</p>
        ) : (
          <>
            <p className="text-sm">{customer.phone}</p>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt>Marmitas a fiado</dt>
                <dd>
                  {sizes.count} · P {sizes.p} / M {sizes.m} / G {sizes.g}
                </dd>
              </div>
              <div>
                <dt>Compras a fiado</dt>
                <dd>{brl(sizes.value / 100)}</dd>
              </div>
              <div>
                <dt>Pagamentos recebidos</dt>
                <dd>
                  {brl(
                    receipts.reduce(
                      (sum, p) => sum + Math.round(Number(p.amount) * 100),
                      0,
                    ) / 100,
                  )}
                </dd>
              </div>
              <div>
                <dt>Saldo a pagar</dt>
                <dd>
                  {balance === undefined
                    ? "Indisponível"
                    : brl(Math.max(0, balance))}
                </dd>
              </div>
            </dl>
            <section>
              <h3 className="font-display">Compras</h3>
              {purchases.length ? (
                <ul className="divide-y">
                  {purchases.map((o) => (
                    <li
                      key={o.id}
                      className="flex flex-wrap justify-between gap-2 py-2 text-sm"
                    >
                      <span>
                        {fullDate(o.order_date)} ·{" "}
                        {formatSizes(o.qty_g, o.qty_m, o.qty_p, o.quantity)}
                      </span>
                      <strong>{brl(Number(o.total))}</strong>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm">Nenhuma compra a fiado.</p>
              )}
            </section>
            <section>
              <h3 className="font-display">Pagamentos</h3>
              {receipts.length ? (
                <ul className="divide-y">
                  {receipts.map((p) => (
                    <li
                      key={p.id}
                      className="flex justify-between py-2 text-sm"
                    >
                      <span>{fullDate(p.paid_at)}</span>
                      <strong>{brl(Number(p.amount))}</strong>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm">Nenhum pagamento registrado.</p>
              )}
            </section>
            <ReceivableContact customer={customer} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
