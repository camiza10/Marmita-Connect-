ALTER TABLE public.whatsapp_connections
  DROP CONSTRAINT whatsapp_connections_phone_number_id_check,
  DROP CONSTRAINT whatsapp_connections_whatsapp_business_account_id_check,
  ADD CONSTRAINT whatsapp_connections_identity_check CHECK (
    (connection_mode = 'qr_bridge_inbound'
      AND provider_instance_id IS NOT NULL
      AND provider_instance_id ~ '^mc-[0-9a-f-]{36}$'
      AND phone_number_id = 'qr:' || provider_instance_id
      AND whatsapp_business_account_id = 'qr:' || provider_instance_id)
    OR (connection_mode <> 'qr_bridge_inbound'
      AND phone_number_id ~ '^[0-9]{5,32}$'
      AND whatsapp_business_account_id ~ '^[0-9]{5,32}$')
  );

-- Vínculo e indicador do painel mudam na mesma transação.
CREATE FUNCTION public.sync_qr_connected() RETURNS trigger LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.connection_mode = 'qr_bridge_inbound' THEN
    UPDATE public.companies SET whatsapp_connected = (NEW.status = 'ativo')
      WHERE id = NEW.company_id AND whatsapp_connected IS DISTINCT FROM (NEW.status = 'ativo');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_qr_connected() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER sync_qr_connected AFTER INSERT OR UPDATE ON public.whatsapp_connections
  FOR EACH ROW EXECUTE FUNCTION public.sync_qr_connected();

CREATE INDEX whatsapp_messages_qr_history ON public.whatsapp_messages
  (company_id, phone_number_id, phone, received_at DESC) WHERE phone_number_id LIKE 'qr:%';

CREATE UNIQUE INDEX whatsapp_connections_active_qr_phone ON public.whatsapp_connections(display_phone_number)
  WHERE connection_mode = 'qr_bridge_inbound' AND status = 'ativo';

-- Não permitir que o formulário da Meta sobrescreva uma sessão QR ainda vinculada.
CREATE FUNCTION public.guard_qr_replacement() RETURNS trigger LANGUAGE plpgsql
SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.connection_mode = 'qr_bridge_inbound' AND OLD.status <> 'inativo'
     AND NEW.phone_number_id IS DISTINCT FROM OLD.phone_number_id THEN
    RAISE EXCEPTION 'Desconecte o WhatsApp por QR antes de trocar a integração';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_qr_replacement() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_qr_replacement BEFORE UPDATE ON public.whatsapp_connections
  FOR EACH ROW EXECUTE FUNCTION public.guard_qr_replacement();
