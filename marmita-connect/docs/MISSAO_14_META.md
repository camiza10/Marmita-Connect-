# Missão 14 · WhatsApp Business e painel

## Conectar a primeira marmitaria

Entre como administrador e abra **Mensagens → Integração do WhatsApp Business → Conectar pela Meta**. No Facebook Login for Business, escolha a conta empresarial e o número que já usa no WhatsApp Business. A Meta determina a elegibilidade para Coexistência e apresenta o QR Code quando o fluxo oficial o exige. O aplicativo só salva o vínculo depois de verificar na Graph API a conta empresarial (WABA), o número, o acesso do usuário do sistema e a inscrição para receber eventos.

O proprietário envia o cardápio manualmente. O evento oficial `messages` traz o pedido do cliente para a fila e para o interpretador Gemini. O evento `smb_message_echoes` identifica o que a marmitaria enviou pelo WhatsApp Business. Um `OK` ou `OKK` avulso, reconhecido pelas regras financeiras existentes, confirma a venda como paga ou fiada. O processo confere empresa, conta, número comercial, contato e duplicidade. Os demais textos da marmitaria servem de contexto. O aplicativo não envia mensagens ao cliente.

## Configuração por ambiente

1. No painel do app da Meta, configure o Facebook Login for Business com Embedded Signup para WhatsApp Business e a opção de Coexistência. Habilite o Login pelo SDK JavaScript e autorize o domínio HTTPS correspondente. Obtenha o ID do aplicativo e o ID da configuração de login.
2. No servidor, configure `WHATSAPP_APP_ID` e `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID`. Preserve os valores de `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` e `WHATSAPP_ACCESS_TOKEN`. O usuário do sistema precisa de acesso ao número da marmitaria para que o worker consiga baixar mídias. Cadastre segredos somente no ambiente autorizado.
3. Em Webhooks do app Meta, selecione `whatsapp_business_account`. Configure o callback como a origem do ambiente seguida de `/api/public/whatsapp/meta-webhook` e use o token de verificação daquele ambiente. Assine `messages` e `smb_message_echoes`. A integração usa a Graph API v25.0.
4. Para conectar números de terceiros, confira o status do negócio, modo do app, aprovação e acesso avançado às permissões `whatsapp_business_management` e `whatsapp_business_messaging` no painel da Meta. Verifique também os requisitos de provedor de tecnologia do modelo de operação. A elegibilidade final depende da Meta e do número real.
5. Em produção, `MARMITA_PUBLIC_ORIGIN` corresponde a `https://marmita-connect10.vercel.app`. No Preview, use `https://marmita-connect10-git-missao-12-2-marmita-connect.vercel.app`. A fila do Preview exige Supabase exclusivo de homologação com `STAGING_PROJECT_REF`, `PRODUCTION_PROJECT_REF` e as URLs e credenciais correspondentes. Use uma configuração do app Meta com callback de homologação independente para poupar as assinaturas de produção.

A aplicação deixou de consumir `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_PUBLIC_ORIGIN` e `WHATSAPP_QR_WEBHOOK_SECRET`. A rota anterior retorna HTTP 410. O histórico do Drizzle, inclusive a migration 0025, permanece intacto.

[Documentação de Embedded Signup da Meta](https://developers.facebook.com/docs/whatsapp/embedded-signup/)

## Publicação e recuperação

O banco real está na migration 0023. As próximas são 0024 (receptor), 0025 (campos de conexão) e 0026 (proteção financeira). O ensaio em PostgreSQL 17.11 validou os 27 registros e hashes, a transação das três pendentes, o rollback de uma falha antes do commit, a repetição sem reaplicação e a compatibilidade de cinco funções com a versão anterior. Não execute o conteúdo de guias históricos da Evolution.

Antes da publicação, confirme a disponibilidade e o checksum da cópia externa criptografada e da chave de recuperação. Faça a homologação externa com conta, número e callback de teste. Após autorização específica, registre o deployment de produção anterior e o ponto de recuperação, aplique apenas as três pendentes com o journal na mesma transação e verifique hashes, fila, autenticação e painel. Em caso de falha do aplicativo, reative o deployment anterior compatível. Uma recuperação de dados exige restauração isolada e conciliação das vendas recebidas após o backup.
