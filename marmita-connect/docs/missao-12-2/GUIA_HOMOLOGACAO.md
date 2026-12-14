# Primeira marmitaria por QR — roteiro de staging

> Histórico da Missão 12. A configuração atual do WhatsApp está no [guia da integração oficial da Meta](../MISSAO_14_META.md).

Use um projeto Supabase de homologação e um domínio estável para a aplicação. A execução da Missão 12.2 terminou no ambiente local. A autorização para a 0026 abrangeu o pacote e o PostgreSQL local. Os passos que alteram Vercel, Supabase, VPS ou o vínculo do aparelho requerem a autorização do responsável pelo ambiente.

## 1. Conferir o pacote e reproduzir o teste local

Compare o hash publicado com `sha256sum marmita-connect-missao-12-2.zip`. Extraia e entre na pasta do app. Instale Node 24 LTS e PostgreSQL 17 com os binários de servidor. No Ubuntu, se estiverem em instalação versionada, inclua a pasta correspondente no PATH. Execute como usuário comum. A porta local 55439 deve estar livre.

```bash
node --version
npm ci
npm run typecheck
export PATH="/usr/lib/postgresql/17/bin:$PATH"
bash scripts/test-postgres-local.sh
npm run build
```

O script cria uma base temporária privada e executa `npm test` com as migrations. Os três testes hospedados continuam pendentes até a execução em staging descartável.

## 2. Preparar a ponte externa

Dimensionamento inicial sugerido para uma marmitaria piloto: Ubuntu 24.04 LTS, 2 vCPU, 4 GB de RAM, 40 GB em SSD e backup em armazenamento separado. Meça o consumo real antes de adicionar empresas. Aponte o DNS do domínio da ponte para a VPS. Libere 80/443 públicos, restrinja SSH aos administradores e mantenha 8080, 5432 e 6379 sem exposição externa. Libere saída HTTPS para o app e o WhatsApp.

Na VPS, em um diretório contendo a cópia de `deploy/evolution` do pacote, execute:

```bash
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2 caddy openssl
sudo systemctl enable --now docker
cd deploy/evolution
read -r -p 'Domínio real da ponte, sem https://: ' dominio
umask 077
( set -C
  {
    printf 'EVOLUTION_PUBLIC_ORIGIN=https://%s\n' "$dominio"
    printf 'EVOLUTION_API_KEY=%s\n' "$(openssl rand -hex 32)"
    printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)"
  } > .env
)
sudo docker compose config --quiet
sudo docker compose pull
sudo docker image inspect evoapicloud/evolution-api:v2.3.7 --format '{{json .RepoDigests}}'
sudo docker compose up -d
sudo docker compose ps
```

Versão de referência do contrato: **Evolution API 2.3.7**, imagem `evoapicloud/evolution-api:v2.3.7`. Registre o digest obtido no pull. A auditoria verificou o código dessa versão; a execução da imagem na VPS é uma etapa de homologação. O arquivo Compose usa PostgreSQL e Redis próprios, três volumes nomeados e `restart: unless-stopped`. Mantenha o mesmo projeto Compose, diretório e arquivo privado de ambiente ao reiniciar. A retenção de stdout da API está desabilitada porque essa versão pode imprimir mensagens e informações de sessão.

## 3. Ativar HTTPS e limitar operações

Em uma VPS nova, adicione o seguinte bloco ao Caddyfile em `/etc/caddy/Caddyfile`. Substitua DOMINIO_DA_PONTE pelo domínio informado no passo 2. Preserve os outros sites se já existirem. O Caddy obtém o certificado via DNS público e portas 80/443.

```caddy
DOMINIO_DA_PONTE {
    @create {
        method POST
        path /instance/create
    }
    @query {
        method GET
        path /instance/fetchInstances /instance/connect/* /instance/connectionState/*
    }
    @remove {
        method DELETE
        path /instance/delete/*
    }
    route {
        reverse_proxy @create 127.0.0.1:8080
        reverse_proxy @query 127.0.0.1:8080
        reverse_proxy @remove 127.0.0.1:8080
        respond 404
    }
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -sS -o /dev/null -w '%{http_code}\n' "https://$dominio/instance/fetchInstances"
```

A requisição sem chave deve receber recusa de autenticação. 502 indica falha de proxy/upstream. Não ative captura de cabeçalhos, URLs com tokens, corpo ou QR no proxy. Para recuperação, faça backup privado dos dados, volume de sessões, Redis e .env da ponte na mesma janela de consistência, com a ponte parada. Exercite a restauração em uma rede separada antes de reconectar o número.

## 4. Configurar o ambiente Vercel

No projeto da Vercel, em Settings → Environment Variables, selecione exclusivamente o ambiente de homologação. Use uma origem HTTPS estável que a VPS consiga alcançar sem cookie de preview. Só os dois valores VITE_ da tabela devem entrar no frontend durante o build.

| Variável | Onde obter, escopo e uso |
|---|---|
| VITE_SUPABASE_URL e SUPABASE_URL | Project URL em Supabase → Connect/API do mesmo projeto de staging. Uma no build, outra no servidor. |
| VITE_SUPABASE_ANON_KEY e SUPABASE_ANON_KEY | Mesma publishable key ou anon compatível do projeto, em Settings → API Keys. |
| SUPABASE_SERVICE_ROLE_KEY | Secret/service_role do projeto, somente no servidor. |
| DATABASE_URL e STAGING_DATABASE_URL | Supabase → Connect → Session pooler, com a senha desse banco e TLS. Usar no runner que migra/testa, sem prefixo público. Não é a URL HTTP do Supabase. |
| STAGING_PROJECT_REF e PRODUCTION_PROJECT_REF | Referências dos dois projetos nos respectivos painéis; usadas para confirmar isolamento nos scripts de staging. |
| RESTORE_TEST_DATABASE_URL | Banco isolado destinado exclusivamente ao ensaio de restauração. |
| GEMINI_API_KEY | Chave com cota disponível no Google AI Studio para o modelo configurado no projeto. |
| CRON_SECRET | Segredo exclusivo do ambiente, gerado com `openssl rand -hex 32`. Usado em Bearer no dreno de fila. CRON_SECRET_PREVIOUS serve à janela de rotação. |
| EVOLUTION_API_URL | Origem HTTPS da ponte, sem caminho. |
| EVOLUTION_API_KEY | Copiar por canal privado de EVOLUTION_API_KEY em deploy/evolution/.env. |
| MARMITA_PUBLIC_ORIGIN | Origem HTTPS estável do **app** de staging. |
| WHATSAPP_QR_WEBHOOK_SECRET | Novo segredo mestre exclusivo, `openssl rand -hex 32`. O backend deriva chaves de sessão e callback por instância. |
| WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN, WHATSAPP_ACCESS_TOKEN | Para a integração Meta já existente: segredo do app Meta, token de verificação combinado com a Meta e token de sistema do ambiente, respectivamente. O pareamento por QR utiliza as variáveis da ponte. |

Para opções de retenção, limitação de eventos e proxies, consulte .env.example. Use valores reais do ambiente nos campos protegidos. Em Supabase Auth, cadastre a Site URL/redirect da aplicação de staging e confirme o e-mail do operador. O perfil precisa pertencer à empresa e ter autorização administrativa.

## 5. Conferir e aplicar apenas as migrations pendentes

Antes de qualquer operação remota, confirme a autorização específica para o ambiente e recupere seu histórico de aplicação. No runner privado, carregue STAGING_DATABASE_URL de um gerenciador de segredos. Confira a referência do projeto no painel. Uma tabela public existente sozinha não comprova o conjunto de migrations aplicado.

```bash
: "${STAGING_DATABASE_URL:?Defina a conexão de staging}"
umask 077
pasta_backup=$(mktemp -d)
pg_dump --format=custom --no-owner --file="$pasta_backup/staging.dump" "$STAGING_DATABASE_URL"
pg_restore --list "$pasta_backup/staging.dump" > "$pasta_backup/conteudo.txt"
sha256sum "$pasta_backup/staging.dump"
psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -c "select current_database(), to_regclass('drizzle.__drizzle_migrations');"
```

Verifique a restauração do backup em uma base descartável compatível com Supabase e retenha a cópia protegida. Quando a tabela de histórico Drizzle existir, compare a sequência de hashes com os arquivos do pacote:

```bash
sha256sum drizzle/migrations/*.sql
psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -c 'select id,hash,created_at from drizzle.__drizzle_migrations order by created_at;'
```

Se o Drizzle é o mecanismo já usado, o histórico corresponde e o ensaio em cópia restaurada passou, execute **apenas por esse mecanismo**:

```bash
DATABASE_URL="$STAGING_DATABASE_URL" npx --no-install drizzle-kit migrate
```

Se as migrations anteriores foram manuais, use o registro de execução e uma cópia restaurada para confirmar a última versão. **Somente em base manual comprovadamente em 0025**, após a aprovação remota, a pendência deste pacote é:

```bash
psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f drizzle/migrations/0026_guard_unallocated_payment_at_classification.sql
```

Se estiver em 0024 manual confirmada, aplique primeiro `psql "$STAGING_DATABASE_URL" -X -1 -v ON_ERROR_STOP=1 -f drizzle/migrations/0025_whatsapp_qr_connection.sql`. A 0026 já contém BEGIN/COMMIT. Em histórico desconhecido, reconcilie com o backup e o journal antes de avançar. Não repita arquivos financeiros antigos nem misture controle manual e Drizzle. A execução local validou o SQL real, e o migrador hospedado deve ser ensaiado na cópia restaurada.

## 6. Liberar staging e testar a primeira conversa

1. Após autorização de deploy, publique o pacote no **ambiente de homologação**. Configure Node 24.x, instalação com npm ci e build com npm run build. Em um navegador privado, autentique um administrador de A e confirme a empresa. Com um segundo perfil, autentique B. Confira a saúde pública com `curl -fsS "$MARMITA_PUBLIC_ORIGIN/api/public/health"`.
2. Em A, abra WhatsApp → Ponte QR Code Externa → Conectar WhatsApp. O backend gera o nome da instância, envia ao provedor a URL `/api/public/whatsapp/qr-webhook`, o cabeçalho individual e os eventos MESSAGES_UPSERT e CONNECTION_UPDATE. Aguarde a renovação de um QR antes de escanear. No celular de A, abra WhatsApp Business → Aparelhos conectados → Conectar aparelho. Compare o número exibido no app com o do celular.
3. Anote no painel a quantidade de pedidos pagos e fiados e os totais antes do teste. No celular da marmitaria, envie a um cliente de teste o cardápio em texto ou com legenda. Pelo cliente, peça duas médias. Espere o pedido ficar aguardando classificação. Um OK do cliente e uma frase “tudo OK” da marmitaria devem manter o pedido pendente.
4. Pelo celular da marmitaria, digite **OK**, sem citação. Confira a mesma venda, quantidade, total e estado pago no painel. Não deve haver nova dívida nem segunda venda. Registre o horário de envio, do processamento e da atualização visível.
5. Com outro cliente e sem outro pedido pendente dele, repita a conversa e digite **OKK** pelo celular da marmitaria. Confira fiado, total em aberto do cliente e apenas uma venda. Confira em B que nenhum dos dois clientes, pedidos ou valores de A apareceu. Registre somente identificadores internos e resultados, sem QR, tokens ou conversas privadas.
6. Valide expiração, perda de sessão e recuperação. Reinicie a ponte com `sudo docker compose restart api` e aguarde o estado real. Faça outro pedido após a reinicialização. Desvincule o aparelho pelo celular, confira o estado no app, reconecte, escaneie e repita o teste. Por fim, valide Desconectar no app e confira a lista de aparelhos no celular. Não remova volumes.
7. Confira nos celulares que só os participantes enviaram mensagens. Uma mensagem comercial identifica o lado da conversa; automações externas que usam o mesmo número podem aparecer como fromMe. Para esse piloto, desative essas automações. Cardápios exclusivamente em imagem, áudio e LID sem telefone alternativo requerem validação manual.

## 7. Diagnóstico e recuperação

| Sintoma | Verificação e ação |
|---|---|
| Login volta ao início ou health dá 503 | Confirme o projeto das chaves pública e privada, a chave incorporada no build e a Site URL do Auth. Confira acesso PostgREST a public.companies e o perfil da conta. |
| QR ausente ou expirado | Confira DNS/TLS, docker compose ps, EVOLUTION_API_URL e credencial da ponte. Mantenha a tela aberta para renovação. A imagem vem do provedor. |
| Abriu sessão mas aparece pendente | Verifique se o telefone do aparelho é o correto e se a ponte fornece estado open e ownerJid identificável. Verifique os volumes após reinício. |
| Não chegaram mensagens | Confira acesso da VPS ao callback sem proteção de preview. 401 indica segredo/instância incorretos, 429 indica limite, 503 exige nova tentativa após restabelecer a dependência. Verifique também data/hora dos servidores. |
| Evento entrou, dashboard não mudou | Confira no app fila, erros de IA, cotas Gemini, estado aguardando/revisar, autoria e se há um único pedido do dia na conversa. Mensagens empatadas no mesmo segundo e saldo de pagamento parcial exigem revisão. |
| Fila atrasou | O fallback do vercel.json está configurado para 03:00 UTC uma vez ao dia. Meça o dreno acionado no webhook e a latência no piloto. Um evento perdido pelo provedor antes da entrega não é recuperado pelo dreno. |
| Chave perdida ou suspeita | Restrinja acesso à VPS, revogue as sessões da ponte/aparelhos, gere novos segredos de staging e pareie outra vez. Nunca copie cabeçalhos ou o QR para logs. |

Com a aplicação apontando apenas para staging e pendências revisadas, o operador autorizado pode acionar o dreno existente. Esse comando processa dados da fila:

```bash
curl --fail-with-body -X POST -H "Authorization: Bearer $CRON_SECRET" "$MARMITA_PUBLIC_ORIGIN/api/internal/whatsapp/drain-queue"
```

**Rollback.** Interrompa o piloto e a ingestão da empresa pela tela WhatsApp; se a ponte estiver fora do ar, desvincule o aparelho no celular. Preserve eventos e trilha financeira. Reverta o app para o artefato anterior verificado pela Vercel. A 0026 é compatível com as assinaturas da 12.1 e mantém a proteção de saldo mesmo com o app anterior. Não reverta a proteção em banco com novos lançamentos. Para recuperar banco ou volumes, restaure a cópia em um destino isolado, reconcilie eventos posteriores e valide saldos antes de uma troca autorizada. Nunca conecte duas cópias da mesma sessão simultaneamente.

Baileys é independente do WhatsApp. Mudanças no protocolo e encerramentos de sessão podem interromper a leitura. Existe risco de restrição do número. O modo somente leitura do Marmita Connect não oferece garantia contra restrições. [Baileys](https://github.com/WhiskeySockets/Baileys) · [Contrato Evolution 2.3.7](https://github.com/EvolutionAPI/evolution-api/tree/2.3.7)
