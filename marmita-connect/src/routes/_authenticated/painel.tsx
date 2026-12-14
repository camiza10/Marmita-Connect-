import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo } from "react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Cell,
  CartesianGrid,
} from "recharts";
import {
  ArrowDownLeft,
  ArrowRight,
  CalendarDays,
  ChartNoAxesColumnIncreasing,
  CircleDollarSign,
  Clock3,
  MessageCircle,
  ReceiptText,
  Soup,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import styles from "@/components/Dashboard.module.css";
import {
  useCompany,
  useDashboardData,
  computeDashboardSummary,
  reconcileDashboardSummaryWithBalances,
  isAwaitingClassification,
  isConfirmedOrder,
  round2,
  whatsappLink,
  type OrderWithCustomer,
} from "@/lib/queries";
import {
  brl,
  isoDay,
  deliveryLabel,
  cycleLabel,
  shortDate,
  formatSizes,
} from "@/lib/format";

export const Route = createFileRoute("/_authenticated/painel")({
  head: () => ({
    meta: [
      { title: "Painel · Marmita Connect" },
      {
        name: "description",
        content: "Resumo de vendas, recebimentos e pedidos da marmitaria.",
      },
      { property: "og:title", content: "Painel · Marmita Connect" },
      {
        property: "og:description",
        content: "Resumo financeiro diário da sua marmitaria.",
      },
    ],
  }),
  component: Painel,
});

const sum = (list: OrderWithCustomer[], f: (o: OrderWithCustomer) => number) =>
  list.reduce((acc, o) => acc + f(o), 0);

function Painel() {
  const companyQuery = useCompany();
  const company = companyQuery.data;
  const {
    orders,
    todayPayments,
    pendingCustomers,
    authoritativeBalances,
    isLoading,
    isError,
  } = useDashboardData(company?.id);

  const today = isoDay();

  const active = useMemo(
    () => orders.filter((o) => o.delivery_status !== "cancelado"),
    [orders],
  );
  const confirmedActive = useMemo(
    () => active.filter((o) => isConfirmedOrder(o)),
    [active],
  );

  const todayOrders = useMemo(
    () => active.filter((o) => o.order_date === today),
    [active, today],
  );

  // CORREÇÃO AUD-06: Fonte única de verdade para saldos por cliente (useCustomerBalances).
  // Nunca passa `todayPayments` como se fosse `allPayments`!
  const balances = useMemo(() => {
    if (authoritativeBalances) {
      return authoritativeBalances.balancesMap;
    }
    return new Map<string, number>();
  }, [authoritativeBalances]);

  const summary = useMemo(() => {
    const base = computeDashboardSummary(
      todayOrders,
      active,
      todayPayments,
      todayPayments,
    );
    if (authoritativeBalances) {
      return reconcileDashboardSummaryWithBalances(
        base,
        authoritativeBalances.totalOpenReceivable,
      );
    }
    let openTotal = 0;
    for (const val of balances.values()) {
      if (val > 0.009) openTotal = round2(openTotal + val);
    }
    return reconcileDashboardSummaryWithBalances(base, openTotal);
  }, [todayOrders, active, todayPayments, authoritativeBalances, balances]);

  const debtors = pendingCustomers
    .map((c) => ({ customer: c, balance: balances.get(c.id) ?? 0 }))
    .filter((d) => d.balance > 0.009)
    .sort((a, b) => b.balance - a.balance);

  const chart = useMemo(() => {
    const days = Array.from({ length: 7 }, (_, i) => isoDay(i - 6));
    return days.map((d) => ({
      dia: shortDate(d + "T12:00:00"),
      iso: d,
      valor: sum(
        confirmedActive.filter((o) => o.order_date === d),
        (o) => Number(o.total),
      ),
    }));
  }, [confirmedActive, today]);

  const dateLabel = new Intl.DateTimeFormat("pt-BR", {
    day: "numeric",
    month: "short",
    timeZone: "America/Sao_Paulo",
  }).format(new Date());

  if (companyQuery.isError || isError) return <p role="alert">Não foi possível carregar os indicadores da marmitaria.</p>;
  if (!company || isLoading || !authoritativeBalances) return <p role="status">Carregando os indicadores…</p>;

  return (
    <div className={styles["dashboard"]}>
      <section aria-labelledby="resumo-hoje">
        <div className={styles["sectionHeading"]}>
          <h1 id="resumo-hoje">Resumo de hoje</h1>
          <span className={styles["date"]}>
            <CalendarDays size={15} />
            {dateLabel}
          </span>
        </div>
        <div className={styles["kpis"]}>
          <Metric
            label="Total de vendas"
            value={brl(summary.general.classifiedRevenue)}
            icon={ChartNoAxesColumnIncreasing}
            tone="navy"
          />
          <Metric
            label="Total recebido"
            value={brl(summary.general.cashReceived)}
            icon={ArrowDownLeft}
            tone="green"
          />
          <Metric
            label="A receber"
            value={brl(summary.general.accountsReceivableOpen)}
            icon={Clock3}
            tone="red"
          />
          <Metric
            label="Marmitas vendidas"
            value={String(summary.general.confirmedMealsCount)}
            icon={Soup}
            tone="blue"
          />
        </div>
      </section>

      <div className={styles["salesGrid"]}>
        <SalesBlock
          title="Vendas pagas"
          amount={summary.paidSales.amount}
          sizes={summary.paidSales}
          icon={CircleDollarSign}
          tone="green"
        />
        <SalesBlock
          title="Vendas fiadas"
          amount={summary.fiadoSales.pendingAmount}
          sizes={summary.fiadoSales}
          icon={Wallet}
          tone="red"
        />
      </div>

      <section className={styles["sheet"]} aria-labelledby="vendas-semana">
        <h2 id="vendas-semana">Vendas dos últimos 7 dias</h2>
        <div className={styles["chart"]}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              data={chart}
              margin={{ top: 8, right: 4, left: 0, bottom: 0 }}
            >
              <CartesianGrid
                vertical={false}
                stroke="var(--border)"
                strokeDasharray="3 5"
              />
              <XAxis
                dataKey="dia"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              />
              <YAxis
                width={52}
                tickCount={4}
                axisLine={false}
                tickLine={false}
                tickFormatter={(v: number) =>
                  v.toLocaleString("pt-BR", {
                    notation: "compact",
                    style: "currency",
                    currency: "BRL",
                    maximumFractionDigits: 1,
                  })
                }
                tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
              />
              <Tooltip
                cursor={{ fill: "var(--muted)" }}
                formatter={(v: number) => [brl(Number(v)), "Vendas"]}
                contentStyle={{
                  background: "var(--card)",
                  color: "var(--foreground)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  fontSize: 12,
                }}
              />
              <Bar
                dataKey="valor"
                maxBarSize={48}
                radius={[5, 5, 0, 0]}
                isAnimationActive={false}
              >
                {chart.map((c) => (
                  <Cell
                    key={c.iso}
                    fill={c.iso === today ? "var(--bar-today)" : "var(--bar)"}
                  />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </section>

      <div className={styles["lists"]}>
        <section className={styles["sheet"]}>
          <div className={styles["sectionHeading"]}>
            <h2>Clientes com pagamentos pendentes</h2>
            <Link
              to="/fiado"
              className={styles["more"]}
              aria-label="Ver todos os clientes com pagamentos pendentes"
            >
              <ArrowRight size={18} />
            </Link>
          </div>
          {debtors.length === 0 && (
            <p className={styles["empty"]}>Nenhum cliente com saldo em aberto.</p>
          )}
          {debtors.slice(0, 4).map(({ customer, balance }) => (
            <div key={customer.id} className={styles["listRow"]}>
              <div className={styles["rowContent"]}>
                <strong>{customer.name}</strong>
                <small>
                  {cycleLabel[customer.payment_cycle]} ·{" "}
                  {customer.status === "atrasado" ? "Atrasado" : "Pendente"}
                </small>
                <small>{customer.phone}</small>
              </div>
              <b className={styles["debt"]}>{brl(balance)}</b>
              <a
                className={styles["more"]}
                href={whatsappLink(
                  customer.phone,
                  `Olá ${customer.name}! Passando para lembrar do fechamento das marmitas: total de ${brl(balance)}. Obrigado!`,
                )}
                target="_blank"
                rel="noreferrer"
                aria-label={`Cobrar ${customer.name} no WhatsApp`}
                title="Cobrar no WhatsApp"
              >
                <MessageCircle size={18} />
              </a>
            </div>
          ))}
        </section>
        <section className={styles["sheet"]}>
          <div className={styles["sectionHeading"]}>
            <h2>Pedidos recentes</h2>
            <Link
              to="/pedidos"
              className={styles["more"]}
              aria-label="Ver todos os pedidos"
            >
              <ArrowRight size={18} />
            </Link>
          </div>
          {isLoading && <p className={styles["empty"]}>Carregando pedidos…</p>}
          {!isLoading && todayOrders.length === 0 && (
            <p className={styles["empty"]}>Nenhum pedido hoje.</p>
          )}
          {todayOrders.map((o) => (
            <div key={o.id} className={styles["listRow"]}>
              <ReceiptText size={18} className={styles["rowIcon"]} />
              <div className={styles["rowContent"]}>
                <strong>{o.customers?.name}</strong>
                <small>
                  {formatSizes(o.qty_g, o.qty_m, o.qty_p, o.quantity)} ·{" "}
                  {o.source === "whatsapp" || o.source === "mensagem"
                    ? "WhatsApp"
                    : "Manual"}
                </small>
                <small>{deliveryLabel[o.delivery_status]}</small>
              </div>
              <div className={styles["orderValue"]}>
                <b>{brl(Number(o.total))}</b>
                <small>
                  {isAwaitingClassification(o)
                    ? "Aguardando OK/OKK"
                    : o.paid
                      ? "OK · Pago"
                      : "OKK · Fiado"}
                </small>
              </div>
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  icon: Icon,
  tone,
}: {
  label: string;
  value: string;
  icon: LucideIcon;
  tone: string;
}) {
  return (
    <div className={styles["metric"]} data-tone={tone}>
      <span className={styles["metricIcon"]}>
        <Icon size={19} />
      </span>
      <span className={styles["metricLabel"]}>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function SalesBlock({
  title,
  amount,
  sizes,
  icon: Icon,
  tone,
}: {
  title: string;
  amount: number;
  icon: LucideIcon;
  tone: string;
  sizes: { qtyP: number; qtyM: number; qtyG: number; totalMeals: number };
}) {
  return (
    <section className={styles["sale"]} data-tone={tone}>
      <div className={styles["saleHeader"]}>
        <h2>
          <Icon size={20} />
          {title}
        </h2>
        <strong>{brl(amount)}</strong>
      </div>
      <dl className={styles["sizes"]}>
        {Object.entries({
          P: sizes.qtyP,
          M: sizes.qtyM,
          G: sizes.qtyG,
          Total: sizes.totalMeals,
        }).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
