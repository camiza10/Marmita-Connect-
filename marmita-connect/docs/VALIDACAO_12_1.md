# Missão 12.1 · Resultado da validação local

Base recebida (SHA-256): `69ab2f79f7b4636d2e139f007481eb0c7bb222714a2626c805289fdcde6b1c1a`.

| Verificação | Resultado |
|---|---|
| Node | 24.22.3 |
| Vitest em extração limpa | 215 aprovados, 20 ignorados, 0 falhas |
| Build de produção | Vite e Nitro concluídos |
| Typecheck | 99 diagnósticos. A base original com as mesmas dependências apresentou 107. Os diagnósticos restantes já têm ocorrências nos mesmos arquivos e categorias da base. |
| Banco | PGlite 0.6.2, PostgreSQL embarcado com papéis locais. As 26 migrations foram aplicadas. A ativação e desconexão refletiram em companies.whatsapp_connected. As RPCs de pedido e classificação produziram pago e fiado. Repetir o evento retornou duplicate. |
| Preservação | 25 SQL originais idênticos byte a byte. As 25 entradas iniciais do journal e o webhook oficial da Meta foram preservados. |
| Integração Evolution | Contrato exercitado com respostas simuladas. Criação e credenciais individuais, passagem de QR, verificação do número, expiração, desconexão e novo pareamento. |
| Mensagens | Webhook testado com os dois lados da conversa, descarte de grupos e status, confirmação exata, duplicata de contexto, falha de fila e rejeição de credencial de outra instância. Prompt do Gemini testado com histórico isolado. |
| WhatsApp Business físico | Pendente. Sem VPS Evolution fornecida, celular pareado, conversa real ou confirmação visual em dashboard de staging. |
| Mídia | Texto e legendas no QR. OCR de cardápio e transcrição de áudio da ponte ficam fora desta versão. |

O Docker Compose foi preparado para a versão 2.3.7, consultando a implementação do provedor. A pilha Docker externa não foi iniciada nesta execução. A lista de validação com celular e os comandos de instalação ficam no guia MISSAO_12_1_QR.md.

## Arquivos alterados

- `.env.example`
- `drizzle/migrations/meta/_journal.json`
- `src/components/WhatsAppConnection.tsx`
- `src/integrations/supabase/types.ts`
- `src/lib/argon4-fixes.test.ts`
- `src/lib/interpret.server.ts`
- `src/lib/missao12-whatsapp-receptor.test.ts`
- `src/lib/queries.ts`
- `src/lib/whatsapp.functions.ts`
- `src/lib/whatsapp.server.ts`
- `src/routeTree.gen.ts`
- `src/routes/api/public/whatsapp/qr-webhook.ts`

## Arquivos acrescentados

- `deploy/evolution/compose.yaml`
- `docs/MISSAO_12_1_QR.md`
- `docs/VALIDACAO_12_1.md`
- `drizzle/migrations/0025_whatsapp_qr_connection.sql`
- `package-lock.json`
- `src/components/WhatsAppQr.tsx`
- `src/lib/evolution.server.ts`
- `src/lib/qr-flow.test.ts`
- `src/lib/qr-identity.server.ts`
- `tests/qr-postgres-smoke.mjs`

O ajuste na fixture de cron usa segredos de teste com comprimento aceito pela validação original. A fixture de desconexão cobre o filtro pelo modo de conexão. O lockfile registra as versões efetivamente usadas nos testes. O arquivo de rotas foi atualizado pelo gerador do projeto para incluir a rota QR.
