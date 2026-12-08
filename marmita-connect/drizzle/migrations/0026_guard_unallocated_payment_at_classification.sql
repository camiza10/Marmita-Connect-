BEGIN;

-- Mesmo critério de crédito utilizado pelo FIFO e pelo contexto de eco.
-- Ambos os commits consultam este saldo após bloquear o cliente, na mesma
-- ordem usada em register_payment. O histórico financeiro não é reescrito.
CREATE FUNCTION public.financial_has_unallocated_payment(_company uuid, _customer uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT sum(amount) FROM public.payments
                    WHERE company_id = _company AND customer_id = _customer), 0)
      <> coalesce((SELECT sum(total) FROM public.orders
                    WHERE company_id = _company AND customer_id = _customer
                      AND paid AND settled_by_payment AND delivery_status <> 'cancelado'), 0)
$$;
REVOKE ALL ON FUNCTION public.financial_has_unallocated_payment(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.financial_command_context(
  _order_id uuid,
  _event_id uuid,
  _command text,
  _received_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  comp uuid;
  ord public.orders%ROWTYPE;
  cust public.customers%ROWTYPE;
  conv text;
  ph text;
BEGIN
  comp := public.financial_require_operator();

  SELECT * INTO ord FROM public.orders WHERE id = _order_id AND company_id = comp;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido não encontrado';
  END IF;

  SELECT * INTO cust FROM public.customers WHERE id = ord.customer_id AND company_id = comp;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cliente não encontrado';
  END IF;

  ph := coalesce(nullif(ord.financial_phone, ''), public.financial_phone_key(cust.phone));
  conv := coalesce(nullif(ord.financial_conversation_id, ''), 'operator:' || comp::text || ':' || cust.id::text);

  RETURN jsonb_build_object(
    'body', _command,
    'eventId', _event_id::text,
    'source', 'authenticated_operator',
    'actorAuthorized', true,
    'provenanceVerified', true,
    'standalone', true,
    'quoted', false,
    'forwarded', false,
    'companyId', comp,
    'customerId', cust.id,
    'conversationId', conv,
    'phone', cust.phone,
    'today', (clock_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date::text,
    'commandDate', (_received_at AT TIME ZONE 'America/Sao_Paulo')::date::text,
    'explicitOrderId', ord.id,
    'processedEventIds', coalesce(
      (SELECT jsonb_agg(event_id) FROM public.financial_events WHERE company_id = comp AND event_id = _event_id::text),
      '[]'::jsonb
    ),
    'orders', jsonb_build_array(
      jsonb_build_object(
        'id', ord.id,
        'companyId', comp,
        'customerId', ord.customer_id,
        'conversationId', conv,
        'phone', ph,
        'date', ord.order_date::text,
        'total', ord.total,
        'state', CASE ord.financial_state
          WHEN 'aguardando_classificacao' THEN 'PENDENTE'
          WHEN 'pago' THEN 'PAGO'
          ELSE 'FIADO'
        END,
        'cancelled', ord.delivery_status = 'cancelado',
        'paymentState', CASE WHEN ord.settled_by_payment OR public.financial_has_unallocated_payment(comp, cust.id) THEN 'UNKNOWN' ELSE 'NONE' END,
        'confirmed', ord.financial_state IS DISTINCT FROM 'aguardando_classificacao'
      )
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.financial_classify_order(
  _order_id uuid,
  _event_id uuid,
  _command text,
  _received_at timestamptz,
  _validation_allowed boolean,
  _validation_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  comp uuid;
  ord public.orders%ROWTYPE;
  cust public.customers%ROWTYPE;
  ev public.financial_events%ROWTYPE;
  today date;
  reason text;
  outcome text;
  desired text;
  audit uuid;
  conv text;
  ph text;
  prev_state text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Autenticação obrigatória';
  END IF;
  comp := public.financial_require_operator();
  IF _event_id IS NULL OR _order_id IS NULL OR _received_at IS NULL OR _command IS NULL THEN
    RAISE EXCEPTION 'Contexto financeiro inválido';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(comp::text || ':classify:' || _event_id::text, 0));

  SELECT * INTO ev FROM public.financial_events WHERE company_id = comp AND event_id = _event_id::text;
  IF FOUND THEN
    IF ev.order_id IS DISTINCT FROM _order_id OR ev.command IS DISTINCT FROM _command THEN
      RETURN jsonb_build_object(
        'outcome', 'conflict',
        'reason', 'EVENTO_CONFLITANTE',
        'order_id', _order_id,
        'state', NULL,
        'total', NULL,
        'audit_id', ev.id
      );
    END IF;
    RETURN jsonb_build_object(
      'outcome', 'duplicate',
      'reason', ev.reason,
      'order_id', ev.order_id,
      'state', ev.final_state,
      'total', ev.total,
      'audit_id', ev.id
    );
  END IF;

  SELECT * INTO ord FROM public.orders WHERE id = _order_id AND company_id = comp;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido não encontrado';
  END IF;

  -- Ordem global padronizada: customers FOR UPDATE -> orders FOR UPDATE
  SELECT * INTO cust FROM public.customers WHERE id = ord.customer_id AND company_id = comp FOR UPDATE;
  SELECT * INTO ord FROM public.orders WHERE id = _order_id AND company_id = comp FOR UPDATE;

  prev_state := ord.financial_state;
  today := (clock_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date;
  desired := CASE _command WHEN 'OK' THEN 'pago' WHEN 'OKK' THEN 'fiado' ELSE 'NENHUM' END;
  ph := coalesce(nullif(ord.financial_phone, ''), public.financial_phone_key(cust.phone));
  conv := coalesce(nullif(ord.financial_conversation_id, ''), 'operator:' || comp::text || ':' || cust.id::text);

  reason := CASE
    WHEN _command NOT IN ('OK', 'OKK') THEN 'COMANDO_NAO_RECONHECIDO'
    WHEN (_received_at AT TIME ZONE 'America/Sao_Paulo')::date <> today
      OR _received_at > clock_timestamp() + interval '5 minutes' THEN 'COMANDO_FORA_DO_DIA_ATUAL'
    WHEN ord.financial_state IS DISTINCT FROM 'aguardando_classificacao' THEN 'PEDIDO_JA_CLASSIFICADO'
    WHEN ord.order_date <> today THEN 'PEDIDO_FORA_DO_PERIODO_PERMITIDO'
    WHEN ord.delivery_status = 'cancelado' THEN 'PEDIDO_CANCELADO'
    WHEN cust.id IS NULL OR ph IS DISTINCT FROM public.financial_phone_key(cust.phone) THEN 'CONTEXTO_CONFLITANTE'
    WHEN ord.settled_by_payment OR public.financial_has_unallocated_payment(comp, cust.id) THEN 'PAGAMENTO_PARCIAL_OU_NAO_RASTREAVEL'
    WHEN ord.total <= 0 OR NOT (ord.total < 'Infinity'::numeric) THEN 'VALOR_INVALIDO'
    WHEN _validation_allowed IS DISTINCT FROM true THEN coalesce(_validation_reason, 'VALIDACAO_NAO_APROVADA')
    ELSE 'CONFIRMACAO_VALIDADA'
  END;

  outcome := CASE WHEN reason = 'CONFIRMACAO_VALIDADA' THEN 'classified' ELSE 'blocked' END;

  INSERT INTO public.financial_events(
    company_id, event_id, actor_id, order_id, customer_id, command, source,
    conversation_id, phone, received_at, previous_state, requested_state,
    final_state, total, outcome, reason
  )
  VALUES (
    comp, _event_id::text, auth.uid(), ord.id, cust.id, _command, 'authenticated_operator',
    conv, ph, _received_at, prev_state, desired,
    CASE WHEN outcome = 'classified' THEN desired ELSE prev_state END,
    ord.total, outcome, reason
  )
  RETURNING id INTO audit;

  IF outcome = 'classified' THEN
    SET CONSTRAINTS zz_financial_require_audit_event DEFERRED;

    -- O trigger orders_sync_customer_status sincroniza customers.status apenas se mudar
    UPDATE public.orders
       SET financial_state = desired,
           paid = (_command = 'OK'),
           settled_by_payment = false,
           financial_phone = ph,
           financial_conversation_id = conv,
           financial_last_audit_id = audit
     WHERE id = ord.id;

    SET CONSTRAINTS zz_financial_require_audit_event IMMEDIATE;
  END IF;

  RETURN jsonb_build_object(
    'outcome', outcome,
    'reason', reason,
    'order_id', ord.id,
    'state', CASE WHEN outcome = 'classified' THEN desired ELSE prev_state END,
    'total', ord.total,
    'audit_id', audit
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.financial_classify_by_echo(
  _company_id uuid,
  _customer_id uuid,
  _order_id uuid,
  _event_id text,
  _command text,
  _received_at timestamptz,
  _validation_allowed boolean,
  _validation_reason text,
  _message_id uuid DEFAULT NULL,
  _worker_id text DEFAULT NULL,
  _lease_generation bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  ord public.orders%ROWTYPE;
  cust public.customers%ROWTYPE;
  ev public.financial_events%ROWTYPE;
  echo_msg public.whatsapp_messages%ROWTYPE;
  has_echo_msg boolean := false;
  today date := (clock_timestamp() AT TIME ZONE 'America/Sao_Paulo')::date;
  reason text;
  outcome text;
  desired text;
  audit uuid;
  conv text;
  ph text;
  eligible_count integer;
  prev_state text;
BEGIN
  IF _company_id IS NULL OR _customer_id IS NULL OR _event_id IS NULL OR _received_at IS NULL OR _command IS NULL THEN
    RAISE EXCEPTION 'Contexto financeiro inválido';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(_company_id::text || ':echo:' || _event_id, 0));

  -- AUD-M02-03: Localiza e bloqueia (FOR UPDATE) a mensagem de origem em whatsapp_messages
  -- quando _message_id é fornecido ou quando existe registro correspondente a (_company_id, _event_id).
  IF _message_id IS NOT NULL THEN
    SELECT * INTO echo_msg
      FROM public.whatsapp_messages
     WHERE id = _message_id
       AND company_id = _company_id
       FOR UPDATE;
    has_echo_msg := FOUND;
    IF NOT has_echo_msg THEN
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: mensagem de eco % não encontrada para a empresa %', _message_id, _company_id
        USING ERRCODE = '55P03';
    END IF;
  ELSE
    SELECT * INTO echo_msg
      FROM public.whatsapp_messages
     WHERE company_id = _company_id
       AND message_uid = _event_id
       FOR UPDATE;
    has_echo_msg := FOUND;
  END IF;

  -- AUD-M02-03: Validação obrigatória de posse, geração e validade temporal do lease ANTES de qualquer
  -- efeito ou retorno quando a operação vem de um worker da fila (_worker_id/_lease_generation/_message_id)
  -- ou quando a mensagem em whatsapp_messages possui lease_generation > 0 (impedindo bypass por omissão de parâmetros).
  IF _message_id IS NOT NULL
     OR _worker_id IS NOT NULL
     OR _lease_generation IS NOT NULL
     OR (has_echo_msg AND coalesce(echo_msg.lease_generation, 0) > 0) THEN

    IF NOT has_echo_msg THEN
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: mensagem de origem do eco comercial não encontrada para validação de lease'
        USING ERRCODE = '55P03';
    END IF;

    IF nullif(btrim(_worker_id), '') IS NULL
       OR _lease_generation IS NULL
       OR _lease_generation < 1 THEN
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: worker_id e lease_generation >= 1 são obrigatórios para classificar eco comercial da fila (msg=%)',
        echo_msg.id
        USING ERRCODE = '55P03';
    END IF;

    IF echo_msg.status IS DISTINCT FROM 'processando'
       OR echo_msg.locked_by IS NULL
       OR echo_msg.locked_by IS DISTINCT FROM _worker_id THEN
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: eco comercial % perdeu a posse do lease (locked_by=%, esperado=%, status=%)',
        echo_msg.id, coalesce(echo_msg.locked_by, 'NULL'), _worker_id, coalesce(echo_msg.status, 'NULL')
        USING ERRCODE = '55P03';
    END IF;

    IF echo_msg.lease_generation IS DISTINCT FROM _lease_generation THEN
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: geração de lease obsoleta para eco comercial % (esperada %, atual %)',
        echo_msg.id, _lease_generation, echo_msg.lease_generation
        USING ERRCODE = '55P03';
    END IF;

    IF echo_msg.locked_until IS NULL OR echo_msg.locked_until < clock_timestamp() THEN
      RAISE EXCEPTION 'MESSAGE_LEASE_LOST: lease expirado para eco comercial % (locked_until=%, now=%)',
        echo_msg.id, coalesce(echo_msg.locked_until::text, 'NULL'), clock_timestamp()::text
        USING ERRCODE = '55P03';
    END IF;
  END IF;

  SELECT * INTO ev FROM public.financial_events WHERE company_id = _company_id AND event_id = _event_id;
  IF FOUND THEN
    IF ev.command IS DISTINCT FROM _command OR (ev.order_id IS NOT NULL AND _order_id IS NOT NULL AND ev.order_id <> _order_id) THEN
      RETURN jsonb_build_object(
        'outcome', 'conflict',
        'reason', 'EVENTO_CONFLITANTE',
        'order_id', _order_id,
        'state', NULL,
        'total', NULL,
        'audit_id', ev.id
      );
    END IF;
    RETURN jsonb_build_object(
      'outcome', 'duplicate',
      'reason', ev.reason,
      'order_id', ev.order_id,
      'state', ev.final_state,
      'total', ev.total,
      'audit_id', ev.id
    );
  END IF;

  -- Ordem global padronizada: customers FOR UPDATE -> orders FOR UPDATE
  SELECT * INTO cust FROM public.customers WHERE id = _customer_id AND company_id = _company_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cliente não encontrado';
  END IF;

  ph := public.financial_phone_key(cust.phone);
  conv := 'wa:' || _company_id::text || ':' || cust.id::text;
  desired := CASE _command WHEN 'OK' THEN 'pago' WHEN 'OKK' THEN 'fiado' ELSE 'NENHUM' END;

  SELECT count(*)::int INTO eligible_count
  FROM public.orders
  WHERE company_id = _company_id
    AND customer_id = cust.id
    AND order_date = today
    AND delivery_status <> 'cancelado'
    AND financial_state = 'aguardando_classificacao';

  -- ARGON4-03: se o atendente enviou OK/OKK enquanto a mensagem do cliente ainda está sendo processada
  -- pelo Gemini, sinaliza retry_pending_order sem gravar bloqueio definitivo em financial_events!
  IF eligible_count = 0 AND public.has_inflight_customer_order_message(_company_id, cust.phone) THEN
    RETURN jsonb_build_object(
      'outcome', 'retry_pending_order',
      'reason', 'PEDIDO_EM_PROCESSAMENTO_IA',
      'order_id', NULL,
      'state', NULL,
      'total', NULL,
      'audit_id', NULL
    );
  END IF;

  IF _order_id IS NOT NULL THEN
    SELECT * INTO ord FROM public.orders WHERE id = _order_id AND company_id = _company_id AND customer_id = cust.id FOR UPDATE;
  END IF;

  prev_state := ord.financial_state;

  reason := CASE
    WHEN _command NOT IN ('OK', 'OKK') THEN 'COMANDO_NAO_RECONHECIDO'
    WHEN (_received_at AT TIME ZONE 'America/Sao_Paulo')::date <> today
      OR _received_at > clock_timestamp() + interval '5 minutes' THEN 'COMANDO_FORA_DO_DIA_ATUAL'
    WHEN eligible_count > 1 THEN 'MULTIPLOS_PEDIDOS_ELEGIVEIS'
    WHEN eligible_count = 0 OR ord.id IS NULL THEN coalesce(_validation_reason, 'SEM_PEDIDO_ELEGIVEL')
    WHEN ord.financial_state IS DISTINCT FROM 'aguardando_classificacao' THEN 'PEDIDO_JA_CLASSIFICADO'
    WHEN ord.order_date <> today THEN 'PEDIDO_FORA_DO_PERIODO_PERMITIDO'
    WHEN ord.delivery_status = 'cancelado' THEN 'PEDIDO_CANCELADO'
    WHEN ord.settled_by_payment OR public.financial_has_unallocated_payment(_company_id, cust.id) THEN 'PAGAMENTO_PARCIAL_OU_NAO_RASTREAVEL'
    WHEN ord.total <= 0 OR NOT (ord.total < 'Infinity'::numeric) THEN 'VALOR_INVALIDO'
    WHEN _validation_allowed IS DISTINCT FROM true THEN coalesce(_validation_reason, 'VALIDACAO_NAO_APROVADA')
    ELSE 'CONFIRMACAO_VALIDADA'
  END;

  outcome := CASE WHEN reason = 'CONFIRMACAO_VALIDADA' THEN 'classified' ELSE 'blocked' END;

  INSERT INTO public.financial_events(
    company_id, event_id, actor_id, order_id, customer_id, command, source,
    conversation_id, phone, received_at, previous_state, requested_state,
    final_state, total, outcome, reason
  )
  VALUES (
    _company_id, _event_id, NULL, ord.id, cust.id, _command, 'verified_business_echo',
    conv, ph, _received_at, prev_state, desired,
    CASE WHEN outcome = 'classified' THEN desired ELSE prev_state END,
    ord.total, outcome, reason
  )
  RETURNING id INTO audit;

  IF outcome = 'classified' THEN
    SET CONSTRAINTS zz_financial_require_audit_event DEFERRED;

    UPDATE public.orders
       SET financial_state = desired,
           paid = (_command = 'OK'),
           settled_by_payment = false,
           financial_phone = ph,
           financial_conversation_id = conv,
           financial_last_audit_id = audit
     WHERE id = ord.id;

    SET CONSTRAINTS zz_financial_require_audit_event IMMEDIATE;
  END IF;

  RETURN jsonb_build_object(
    'outcome', outcome,
    'reason', reason,
    'order_id', ord.id,
    'state', CASE WHEN outcome = 'classified' THEN desired ELSE prev_state END,
    'total', ord.total,
    'audit_id', audit
  );
END;
$$;

COMMIT;
