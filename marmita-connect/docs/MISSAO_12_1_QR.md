# Missão 12.1 · Conexão WhatsApp por QR

> Histórico da Missão 12. A configuração atual do WhatsApp está no [guia da integração oficial da Meta](MISSAO_14_META.md).

A tela **WhatsApp → Ponte QR Code Externa → Conectar WhatsApp** pede uma sessão ao servidor Evolution e mostra o PNG devolvido por ele. A ponte usa o modo Baileys de aparelho vinculado. O número continua no WhatsApp Business do restaurante. A integração oficial da Meta continua disponível no seletor.

## Instalar a ponte em uma VPS

Use uma máquina Linux com Docker Engine, Docker Compose v2, OpenSSL e um domínio apontando para ela. O app da Vercel precisa alcançar a ponte por HTTPS. A ponte precisa alcançar o WhatsApp e o webhook público do app. Cada ambiente deve ter sua própria configuração. A referência desta entrega é Evolution API **2.3.7**, imagem **evoapicloud/evolution-api:v2.3.7**. A homologação precisa ser repetida ao mudar a versão.

1. Copie a pasta `deploy/evolution` para a VPS. Nessa pasta, crie um arquivo privado para a ponte. Substitua o domínio antes de executar. Use este comando na primeira instalação, em um diretório sem configuração anterior.

   ```bash
   umask 077
   (set -C
    {
      printf 'EVOLUTION_PUBLIC_ORIGIN=https://evolution.seudominio.com.br\n'
      printf 'EVOLUTION_API_KEY=%s\n' "$(openssl rand -hex 32)"
      printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)"
    } > .env)
   docker compose config --quiet
   docker compose up -d
   docker compose ps
   ```

2. A API escuta em `127.0.0.1:8080`. Redis, PostgreSQL e as sessões usam volumes privados, separados do banco do Marmita Connect. Configure HTTPS no proxy da VPS. Com Caddy instalado no host, adapte o domínio no bloco abaixo do Caddyfile e recarregue o serviço. A lista inclui todas as rotas usadas pelo Marmita Connect. Ela também impede o uso de rotas de envio pelo domínio público.

   ```caddy
   evolution.seudominio.com.br {
       @provision {
           method POST
           path /instance/create
       }
       @read {
           method GET
           path /instance/fetchInstances /instance/connect/* /instance/connectionState/*
       }
       @remove {
           method DELETE
           path /instance/delete/*
       }
       route {
           reverse_proxy @provision 127.0.0.1:8080
           reverse_proxy @read 127.0.0.1:8080
           reverse_proxy @remove 127.0.0.1:8080
           respond 404
       }
   }
   ```

   O Compose desativa a retenção de stdout da API. A implementação de referência imprime mensagens e QR no console. Mantenha desabilitados logs de corpo e cabeçalhos no proxy. Para verificar disponibilidade, use o estado dos contêineres e os códigos HTTP. Restrinja acesso aos volumes e ao arquivo de ambiente.

## Preparar o Marmita Connect

| Variável de servidor | Valor |
|---|---|
| `EVOLUTION_API_URL` | Origem HTTPS da ponte, por exemplo `https://evolution.seudominio.com.br` |
| `EVOLUTION_API_KEY` | Mesmo valor de `EVOLUTION_API_KEY` do arquivo privado da VPS |
| `MARMITA_PUBLIC_ORIGIN` | Origem HTTPS estável do app, por exemplo `https://marmita.seudominio.com.br` |
| `WHATSAPP_QR_WEBHOOK_SECRET` | Segredo mestre exclusivo do app. Gere com `openssl rand -hex 32` |
 
Configure essas quatro variáveis no **servidor** da Vercel, no ambiente correto, sem prefixo `VITE_`. Preserve as configurações já usadas por Supabase, Gemini e pelo worker. A chave global serve para provisionamento e inventário. A aplicação deriva duas chaves independentes por instância, uma para operações de sessão e outra para autenticar o webhook. Uma chave de callback só é aceita com o nome da instância para a qual foi emitida. A rotação do segredo mestre exige desconectar as sessões antes da troca e parear novamente. Em caso de perda do segredo, remova as sessões correspondentes diretamente na ponte antes de reconectar.

**Banco**. Confirme no ambiente de homologação que as migrations até `0024` estão aplicadas. Em banco gerenciado pelo journal do Drizzle, rode `npx drizzle-kit migrate` com `DATABASE_URL` desse ambiente. Se a base já recebeu as 25 migrations manualmente pelo SQL Editor do Supabase, aplique apenas o conteúdo de `drizzle/migrations/0025_whatsapp_qr_connection.sql` dentro de uma transação (`BEGIN;` antes e `COMMIT;` depois). Em caso de falha, confira a versão da base antes de prosseguir. A migration nova permite a identidade QR, protege a associação ativa, sincroniza o indicador do painel e indexa o histórico.

Faça um novo deploy do app. A URL que a aplicação cadastra automaticamente em cada instância é `MARMITA_PUBLIC_ORIGIN/api/public/whatsapp/qr-webhook`. Ela deve estar acessível à VPS, inclusive em previews com proteção de acesso. O webhook oficial da Meta mantém seu endereço original.

## Conectar uma marmitaria

Entre como administrador da empresa. Na tela **WhatsApp**, escolha **Ponte QR Code Externa** e toque em **Conectar WhatsApp**. Se já houver outra integração ativa na empresa, desconecte-a primeiro. No celular da marmitaria, abra **WhatsApp Business → Aparelhos conectados → Conectar um aparelho** e escaneie o código. Aguarde **WhatsApp conectado** e confira o número exibido. O painel consulta o provedor durante o pareamento e renova a imagem. Ao perder a sessão, use **Reconectar WhatsApp**. **Desconectar** encerra e remove a instância na ponte.

O webhook aceita eventos de conversa individual com telefone identificável. O texto e as legendas entram como conteúdo. Um identificador LID exige o telefone alternativo fornecido pela ponte. Grupos, transmissões, confirmações de leitura, notificações e mídia sem texto ficam fora da interpretação. O histórico inclui até 12 mensagens anteriores das últimas 12 horas, da mesma empresa, sessão e conversa. Itens futuros ou com o mesmo segundo da mensagem atual ficam fora para evitar inverter a ordem. Um cardápio exclusivamente em imagem exige que a marmitaria inclua os nomes na legenda para servir de contexto.

Para a confirmação, a marmitaria deve digitar **OK** ou **OKK** como texto separado na conversa individual. Citações, encaminhamentos, legendas e frases como “tudo OK” ficam como contexto. O telefone, o dia, a elegibilidade do pedido e a duplicidade passam pelo mecanismo financeiro da Missão 12. O evento `fromMe` identifica o lado comercial da conversa. A ponte não atesta qual pessoa digitou o texto. Mantenha automações externas de envio desativadas nesse número.

## Homologação com celular

Use contas de teste de duas empresas e dois telefones de cliente. Registre horário, estado de conexão e resultado no painel. Preserve a privacidade das mensagens e do QR.

1. Abra a tela com o servidor Evolution ativo. Aguarde uma renovação, escaneie o QR vigente e confira o número da empresa A.
2. Pelo celular da marmitaria, envie um texto com o cardápio. Pelo cliente, responda “Quero duas médias de frango”. Confira quantidades e cliente no pedido aguardando classificação.
3. Envie “OK” pelo cliente e “tudo OK” pela marmitaria. O pedido deve continuar aguardando. Envie **OK** separado pela marmitaria. Confira **pago** no dashboard e uma única classificação.
4. Repita com outro cliente e **OKK**. Confira o lançamento em **fiado**. Com dois pedidos elegíveis ambíguos, confira a revisão manual.
5. Pareie B com outro número. Confira que o histórico e as classificações de A aparecem somente em A. Durante todo o teste, confira nos dois celulares que as mensagens da conversa foram digitadas pelos participantes.
6. Desvincule o aparelho pelo WhatsApp Business, confira a mudança de estado e reconecte. Depois use **Desconectar** no app e confira a remoção em **Aparelhos conectados**. Repita o pareamento e teste uma nova conversa.

## Reproduzir os testes locais

No diretório do app, use Node >= 22.12 e rode `npm ci`, `npm test`, `npm run typecheck` e `npm run build`. Os testes que inspecionam o bundle no disco devem rodar em uma extração limpa antes do build. O ZIP inclui o lockfile resolvido para esta entrega. O teste SQL opcional usa PostgreSQL embarcado com papéis mínimos de Supabase, sem credenciais externas. Execute os comandos abaixo na raiz do app.

```bash
qr_test_dir=$(mktemp -d)
npm install --prefix "$qr_test_dir" @electric-sql/pglite@0.6.2
cp tests/qr-postgres-smoke.mjs "$qr_test_dir/"
node "$qr_test_dir/qr-postgres-smoke.mjs"
```

Referência de implementação e instalação: [Evolution API 2.3.7](https://github.com/EvolutionAPI/evolution-api/tree/2.3.7).
