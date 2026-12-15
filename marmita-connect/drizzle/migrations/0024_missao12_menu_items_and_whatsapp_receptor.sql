-- ============================================================================
-- MARMITA CONNECT — MISSÃO 12: CARDÁPIO DO RESTAURANTE + RECEPTOR WHATSAPP
-- ============================================================================
-- Preserva integralmente as migrations 0000-0023, regras financeiras OK/OKK,
-- isolamento multiempresa (RLS) e cálculo de preços exclusivo no banco.
-- ============================================================================

-- 1. Cardápio estruturado por empresa (marmitas, bebidas, adicionais, outros)
CREATE TABLE IF NOT EXISTS public.menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'marmita'
    CHECK (category IN ('marmita', 'bebida', 'adicional', 'outro')),
  size text NULL
    CHECK (size IS NULL OR size IN ('P', 'M', 'G')),
  price numeric(10,2) NOT NULL DEFAULT 0
    CHECK (price >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS menu_items_company_active_idx
  ON public.menu_items (company_id, active, category, name);

REVOKE ALL ON public.menu_items FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.menu_items TO authenticated;
GRANT ALL ON public.menu_items TO service_role;
ALTER TABLE public.menu_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS menu_items_company_isolation ON public.menu_items;
CREATE POLICY menu_items_company_isolation
  ON public.menu_items
  FOR ALL TO authenticated
  USING (company_id = public.current_company_id())
  WITH CHECK (company_id = public.current_company_id());

-- 2. Colunas aditivas em public.orders (observações/itens estruturados/entrega)
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS items_json jsonb NULL,
  ADD COLUMN IF NOT EXISTS delivery_address text NULL,
  ADD COLUMN IF NOT EXISTS extras_total numeric(10,2) NOT NULL DEFAULT 0;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_extras_total_nonneg;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_extras_total_nonneg CHECK (extras_total >= 0);

-- 3. Metadados de modo de conexão em public.whatsapp_connections
ALTER TABLE public.whatsapp_connections
  ADD COLUMN IF NOT EXISTS connection_mode text NOT NULL DEFAULT 'cloud_api',
  ADD COLUMN IF NOT EXISTS provider_instance_id text NULL,
  ADD COLUMN IF NOT EXISTS coexistence_enabled boolean NOT NULL DEFAULT false;

-- 4. Atualização retrocompatível de set_order_total():
--    Preserva 100% o cálculo de P/M/G congelado por empresa e soma extras_total
--    exclusivamente quando houver itens extras cadastrados em public.menu_items
--    da mesma company_id (nunca confia em preços vindos da IA/cliente).
CREATE OR REPLACE FUNCTION public.set_order_total()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  pg_price numeric;
  pm_price numeric;
  pp_price numeric;
  v_extras_total numeric := 0;
  v_item jsonb;
  v_menu_price numeric;
  v_qty integer;
  v_item_id uuid;
BEGIN
  IF tg_op = 'UPDATE'
     AND (
       new.company_id,
       new.quantity,
       new.qty_g,
       coalesce(new.qty_m, 0),
       new.qty_p,
       new.unit_price,
       coalesce(new.extras_total, 0),
       coalesce(new.items_json, 'null'::jsonb)
     ) IS NOT DISTINCT FROM (
       old.company_id,
       old.quantity,
       old.qty_g,
       coalesce(old.qty_m, 0),
       old.qty_p,
       old.unit_price,
       coalesce(old.extras_total, 0),
       coalesce(old.items_json, 'null'::jsonb)
     ) THEN
    new.total := old.total;
    new.unit_price := old.unit_price;
    new.extras_total := old.extras_total;
    RETURN new;
  END IF;

  -- Calcula extras exclusivamente a partir do catálogo menu_items da própria empresa
  IF new.items_json IS NOT NULL AND jsonb_typeof(new.items_json) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(new.items_json)
    LOOP
      IF coalesce(v_item->>'categoria', '') IN ('bebida', 'adicional', 'outro')
         AND nullif(btrim(coalesce(v_item->>'menu_item_id', '')), '') IS NOT NULL THEN
        BEGIN
          v_item_id := (v_item->>'menu_item_id')::uuid;
        EXCEPTION WHEN OTHERS THEN
          v_item_id := NULL;
        END;

        IF v_item_id IS NOT NULL THEN
          SELECT mi.price INTO v_menu_price
            FROM public.menu_items mi
           WHERE mi.id = v_item_id
             AND mi.company_id = new.company_id
             AND mi.active = true;

          IF FOUND THEN
            v_qty := greatest(0, coalesce((v_item->>'quantidade')::integer, 1));
            v_extras_total := v_extras_total + round(v_qty * coalesce(v_menu_price, 0), 2);
          END IF;
        END IF;
      END IF;
    END LOOP;
  END IF;

  new.extras_total := round(coalesce(v_extras_total, 0), 2);

  IF coalesce(new.qty_g, 0) + coalesce(new.qty_m, 0) + coalesce(new.qty_p, 0) > 0 THEN
    SELECT price_g, price_m, price_p
      INTO pg_price, pm_price, pp_price
      FROM public.companies
     WHERE id = new.company_id;

    new.quantity := coalesce(new.qty_g, 0) + coalesce(new.qty_m, 0) + coalesce(new.qty_p, 0);
    new.total := round(
      coalesce(new.qty_g, 0) * coalesce(pg_price, 0) +
      coalesce(new.qty_m, 0) * coalesce(pm_price, 0) +
      coalesce(new.qty_p, 0) * coalesce(pp_price, 0) +
      new.extras_total,
      2
    );
    new.unit_price := round(new.total / greatest(new.quantity, 1), 2);
  ELSE
    new.total := round(coalesce(new.quantity, 0) * coalesce(new.unit_price, 0) + new.extras_total, 2);
  END IF;

  RETURN new;
END;
$$;

REVOKE ALL ON FUNCTION public.set_order_total() FROM public, anon, authenticated;

-- 5. Atualização retrocompatível de complete_whatsapp_message_order (mesmos 13 parâmetros):
--    Persiste observações (_parsed->>'observacoes'), entrega (_parsed->>'entrega')
--    e itens estruturados (_parsed->'itens_identificados') mantendo fencing token,
--    idempotência e financial_state = 'aguardando_classificacao'.
CREATE OR REPLACE FUNCTION public.complete_whatsapp_message_order(
  _message_id uuid,
  _company_id uuid,
  _customer_id uuid,
  _qty_p integer,
  _qty_m integer,
  _qty_g integer,
  _order_date date,
  _parsed jsonb,
  _creation_event uuid DEFAULT NULL,
  _phone_key text DEFAULT NULL,
  _source text DEFAULT 'mensagem',
  _worker_id text DEFAULT NULL,
  _lease_generation bigint DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  msg public.whatsapp_messages%ROWTYPE;
  cust public.customers%ROWTYPE;
  ord public.orders%ROWTYPE;
  ph text;
  conv text;
  det_event uuid := coalesce(_creation_event, md5(_company_id::text || ':wa_msg:' || _message_id::text)::uuid);
  v_notes text := nullif(btrim(coalesce(_parsed->>'observacoes', '')), '');
  v_delivery text := nullif(btrim(coalesce(_parsed->>'entrega', '')), '');
  v_items jsonb := CASE
    WHEN _parsed IS NOT NULL AND jsonb_typeof(_parsed->'itens_identificados') = 'array'
    THEN _parsed->'itens_identificados'
    ELSE NULL
  END;
BEGIN
  IF (SELECT auth.uid()) IS NOT NULL THEN
    IF _company_id IS DISTINCT FROM public.financial_require_operator() THEN
      RAISE EXCEPTION 'Empresa inválida para o operador autenticado'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  PERFORM set_config('app.whatsapp_rpc_context', 'on', true);

  SELECT * INTO msg FROM public.whatsapp_messages WHERE id = _message_id AND company_id = _company_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
    RAISE EXCEPTION 'Mensagem não encontrada';
  END IF;

  IF msg.order_id IS NOT NULL THEN
    PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
    RETURN msg.order_id;
  END IF;

  IF _worker_id IS NOT NULL OR _lease_generation IS NOT NULL OR coalesce(msg.lease_generation, 0) > 0 THEN
    IF nullif(btrim(_worker_id), '') IS NULL OR _lease_generation IS NULL OR _lease_generation < 1 THEN
      PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: worker_id e lease_generation válidos são obrigatórios para finalizar mensagem da fila'
        USING ERRCODE = '55P03';
    END IF;

    IF msg.status IS DISTINCT FROM 'processando'
       OR msg.locked_by IS NULL
       OR msg.locked_by IS DISTINCT FROM _worker_id THEN
      PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: mensagem % foi reclamada por outro worker ou perdeu o lease (locked_by=% status=%)',
        _message_id, coalesce(msg.locked_by, 'NULL'), coalesce(msg.status, 'NULL')
        USING ERRCODE = '55P03';
    END IF;

    IF msg.lease_generation IS DISTINCT FROM _lease_generation THEN
      PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: geração de lease obsoleta para mensagem % (esperada %, atual %)',
        _message_id, _lease_generation, msg.lease_generation
        USING ERRCODE = '55P03';
    END IF;

    IF msg.locked_until IS NULL OR msg.locked_until < clock_timestamp() THEN
      PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: lease expirado ou nulo para mensagem % (locked_until=%, now=%)',
        _message_id, coalesce(msg.locked_until::text, 'NULL'), clock_timestamp()::text
        USING ERRCODE = '55P03';
    END IF;
  END IF;

  SELECT * INTO cust FROM public.customers WHERE id = _customer_id AND company_id = _company_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
    RAISE EXCEPTION 'Cliente não encontrado';
  END IF;

  SELECT * INTO ord FROM public.orders WHERE company_id = _company_id AND financial_creation_event = det_event;
  IF NOT FOUND THEN
    ph := coalesce(nullif(btrim(_phone_key), ''), public.financial_phone_key(cust.phone));
    conv := 'wa:' || _company_id::text || ':' || cust.id::text;

    INSERT INTO public.orders(
      company_id, customer_id, qty_p, qty_m, qty_g, quantity, unit_price,
      order_date, paid, settled_by_payment, source, financial_state,
      financial_conversation_id, financial_phone, financial_creation_event,
      notes, items_json, delivery_address
    )
    VALUES (
      _company_id, cust.id, coalesce(_qty_p, 0), coalesce(_qty_m, 0), coalesce(_qty_g, 0),
      coalesce(_qty_p, 0) + coalesce(_qty_m, 0) + coalesce(_qty_g, 0),
      0, _order_date, false, false, coalesce(nullif(btrim(_source), ''), 'mensagem'), 'aguardando_classificacao',
      conv, nullif(ph, ''), det_event,
      v_notes, v_items, v_delivery
    )
    RETURNING * INTO ord;
  END IF;

  UPDATE public.whatsapp_messages
     SET customer_id = _customer_id,
         order_id = ord.id,
         status = 'registrado',
         qty_p = _qty_p,
         qty_m = _qty_m,
         qty_g = _qty_g,
         fiado = false,
         order_date = _order_date,
         parsed = _parsed,
         locked_until = NULL,
         locked_by = NULL,
         next_retry_at = NULL,
         last_error = NULL
   WHERE id = msg.id;

  PERFORM set_config('app.whatsapp_rpc_context', 'off', true);
  RETURN ord.id;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_whatsapp_message_order(uuid, uuid, uuid, integer, integer, integer, date, jsonb, uuid, text, text, text, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_whatsapp_message_order(uuid, uuid, uuid, integer, integer, integer, date, jsonb, uuid, text, text, text, bigint) TO authenticated, service_role;
