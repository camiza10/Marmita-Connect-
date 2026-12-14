# Segurança e isolamento

> Histórico da Missão 12. A configuração atual do WhatsApp está no [guia da integração oficial da Meta](../MISSAO_14_META.md).

| Controle | Evidência local |
|---|---|
| Acesso administrativo ao QR e à sessão | O servidor resolve a empresa a partir do usuário autenticado e verifica is_company_admin. O cliente solicita uma ação sem informar empresa-alvo ou nome da instância. Testes comportamentais exercitaram QR e desconexão de A e B com sessões distintas e Supabase simulado. |
| Limites do banco | PostgreSQL 17.11 com perfis A e B e mesmo telefone. Cada perfil viu exclusivamente suas conexões, clientes, pedidos, mensagens e eventos financeiros. A escrita direta em conexões foi negada. |
| Autenticação do webhook | O callback QR usa chave individual derivada com HMAC, comparação em tempo constante, vínculo com a instância persistida e validação do modo. Chave de A foi recusada para B. O webhook oficial mantém autenticação HMAC do seu próprio payload. |
| Duplicidade e concorrência | Testes repetiram entregas e confirmações, consultaram a trilha financeira persistida e exercitaram pedidos paralelos em duas empresas e com dois clientes da mesma empresa. A 0026 revalida o saldo sob o mesmo bloqueio de cliente utilizado pelo pagamento. |
| Proveniência e ordem | Somente texto comercial independente pode confirmar. A associação QR consulta empresa, instância, telefone e ordem temporal. Origem ausente, outra sessão ou timestamps empatados impedem classificação automática. |
| Sigilo | As chaves administrativas e as chaves derivadas são acessadas no servidor. A varredura do bundle público não encontrou os indicadores de segredos configurados. A resposta de erro do provedor não inclui seu corpo. |
| Aplicação receptora | O teste de regressão procura rotas e SDKs de emissão no código de produção. A integração simulada verifica as chamadas de administração da conexão. O guia limita as rotas públicas da Evolution às operações utilizadas pelo Marmita Connect. |

A chave do callback QR autentica a instância por posse e depende de TLS. Ela é um segredo reutilizado na sessão, portanto o proxy e a VPS devem evitar a retenção de cabeçalhos e corpos. O marcador fromMe identifica o lado comercial da conversa. Uma automação externa com acesso ao número também pode produzir mensagens desse lado. A validação em ambiente hospedado deve conferir HTTPS, controles do proxy, autenticação, isolamento entre contas Supabase e ausência de mensagens extras nos aparelhos. A recuperação da sessão e a entrega de eventos após falha da VPS precisam ser medidas com a ponte real.

O contrato auditado da Evolution 2.3.7 inclui POST instance/create, GET instance/fetchInstances, GET instance/connectionState, GET instance/connect e DELETE instance/delete. A verificação de conexão cruza o estado open do socket com ownerJid identificável no inventário. A API retorna o PNG durante pareamento, e o app atualiza a tela consultando o provedor. O contrato de MESSAGES_UPSERT expõe key.fromMe para mensagens comerciais recebidas pelo vínculo. Testes de contrato usaram respostas simuladas. [Código Evolution 2.3.7](https://github.com/EvolutionAPI/evolution-api/tree/2.3.7)
