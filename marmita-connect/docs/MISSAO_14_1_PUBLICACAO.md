# Missão 14.1 · Aplicativo original

## Domínio e revisões

O projeto de publicação é **marmita-connect10**, da equipe **marmita-connect**. O repositório também recebe checks de um projeto Vercel chamado **marmita-connect**. Os dois nomes aparecem no PR. O domínio do usuário pertence ao primeiro projeto.

| Revisão consultada | Evidência |
| --- | --- |
| `main` em `701c28b` | Seu painel tem seis indicadores. O domínio público serviu `/assets/painel-7CWuyhB2.js` com os rótulos antigos. [Arquivo servido](https://marmita-connect10.vercel.app/assets/painel-7CWuyhB2.js) |
| `missao-12-2` em `a208432` | Continha cinco commits a partir de `701c28b`. O GitHub registrou o sucesso do check do projeto correto, e o bot da Vercel publicou o Preview no PR. [Deployment da Missão 14](https://vercel.com/marmita-connect/marmita-connect10/GiD4wCw4mSUU1dFvQxdGhN6SFbxK) |
| PR de integração | Base `main`, branch de origem `missao-12-2`. Na Vercel, selecione a equipe e o projeto acima e filtre **Deployments → Preview**, branch `missao-12-2`. [PR #1 e checks](https://github.com/camiza10/Marmita-Connect-/pull/1) |

A listagem privada da Vercel respondeu 403 com o acesso desta sessão. As evidências de Preview são do check da Vercel e do comentário do bot no GitHub. O conteúdo do domínio público foi verificado diretamente. A URL de saúde de produção respondeu HTTP 503 com `frontendConfig=unverified` e marcou servidor, configuração do Supabase, PostgreSQL e Supabase Auth como `ok`. O endpoint tenta inspecionar os arquivos estáticos a partir da função. Confira o resultado com o deployment de produção preparado e o login real antes de atribuir o domínio.

## Rotas e testes

Existe um único registro de rotas no aplicativo. As telas abaixo são filhas de `src/routes/_authenticated/route.tsx`, que verifica a sessão do Supabase, monta o mesmo `AppShell` e renderiza a rota no `Outlet`. O painel e Mensagens são os mesmos arquivos de rota existentes na `main`.

| Menu | Caminho | Validação no Chromium |
| --- | --- | --- |
| Painel | `/painel` | Ordem e valores dos quatro indicadores, vendas pagas e fiadas |
| Mensagens | `/whatsapp` | Tabela de preços e seção da Meta no mesmo fluxo. O acesso ao cadastro é verificado pelo servidor com a sessão do administrador |
| Pedidos | `/pedidos` | Lista da empresa autenticada |
| Clientes | `/clientes` | Cadastro da empresa autenticada |
| Fiado | `/fiado` | Cliente devedor da mesma empresa |
| Relatórios | `/relatorios` | Cliente da empresa no relatório |

A proteção anterior substituía a página inteira de Mensagens quando o Preview apontava para uma fila compartilhada. Agora o aviso aparece dentro da tela original. Nesse cenário, o preço fica em consulta e os controles que operam a fila ficam indisponíveis. A consulta de mensagens e a chave de cache também incluem a empresa.

O ensaio usou Chromium a 390 × 844 e 1440 × 900, Supabase Auth (GoTrue), PostgREST e PostgreSQL 17.11 locais. O navegador acessou uma rota protegida como visitante, fez login por senha, percorreu o menu, recarregou o painel, encerrou a sessão e verificou o bloqueio de nova navegação. A base continha duas empresas. Foram exercitados tanto o funcionamento local normal quanto o bloqueio da fila em Preview compartilhado. As credenciais, o banco e os dados do ensaio eram descartáveis. O teste está em `tests/app-navigation.mjs`.

Typecheck e build de produção passaram. Na verificação do bundle, 33 arquivos públicos foram inspecionados sem detecção de segredos. A suíte com PostgreSQL isolado terminou com 250 testes aprovados e 3 de homologação externa pulados.

A suíte do projeto inclui os testes do webhook, do financeiro OK/OKK, da fila e do isolamento. O login com Google externo, o Embedded Signup com uma marmitaria real e a entrega da Meta ao Gemini ainda precisam de homologação no ambiente externo.

## Verificar o ZIP no Codespaces

Abra o terminal do Codespace com a branch atualizada e o arquivo privado `~/marmita-backup-seguro.zip`. Os comandos gravam o checksum fora do repositório. O primeiro checksum gerado hoje identifica a cópia atual. A correspondência com um checksum da data do backup só pode ser comprovada se aquele registro for localizado.

```bash
set -euo pipefail
umask 077
repo=$(git rev-parse --show-toplevel)
git -C "$repo" fetch origin missao-12-2
cd "$HOME"
unzip -tq marmita-backup-seguro.zip
sha256sum marmita-backup-seguro.zip > marmita-backup-seguro.zip.sha256
sha256sum -c marmita-backup-seguro.zip.sha256
```

Use a revisão do PR para o ensaio. O comando cria um checkout temporário e lê apenas o arquivo local cifrado. A imagem deve corresponder à versão Supabase 17.11 da origem. O verificador usa um contêiner descartável sem rede, verifica os papéis da origem com o verificador da Missão 13.3, restaura o dump com donos e concessões, compara os dados e sequências, confere as referências de autenticação e os 24 hashes originais. Insira a senha do GPG somente no terminal privado. O contêiner de restauração é removido ao final.

```bash
export GPG_TTY="$(tty)"
ensaio=$(mktemp -d)
git -C "$repo" worktree add --detach "$ensaio" origin/missao-12-2
bash "$ensaio/marmita-connect/scripts/verify-codespace-backup.sh" \
  "$HOME/marmita-backup-seguro.zip" | tee "$HOME/marmita-restauracao.txt"
git -C "$repo" worktree remove "$ensaio"
```

O formato esperado é um ZIP com um dump PostgreSQL de formato custom e um arquivo de papéis SQL, ambos cifrados com GPG. O relatório válido termina com `RESTAURACAO_VALIDADA`. Um erro interrompe a verificação. A chave de recuperação deve estar disponível pelo meio privado escolhido pelo proprietário.

## Baixar a cópia externa

No **seu computador**, em um diretório privado com GitHub CLI autenticada, execute o bloco abaixo. Copie o nome mostrado por `gh codespace list` quando o terminal solicitar. Em macOS, a última etapa usa o `shasum` nativo.

```bash
set -euo pipefail
umask 077
mkdir -p "$HOME/Backups/Marmita"
cd "$HOME/Backups/Marmita"
destino=$(mktemp -d copia-XXXXXXXX)
cd "$destino"
gh codespace list -R camiza10/Marmita-Connect-
read -r -p 'Nome do Codespace: ' espaco
gh codespace cp -c "$espaco" remote:marmita-backup-seguro.zip .
gh codespace cp -c "$espaco" remote:marmita-backup-seguro.zip.sha256 .
gh codespace cp -c "$espaco" remote:marmita-restauracao.txt .
if command -v sha256sum >/dev/null; then
  sha256sum -c marmita-backup-seguro.zip.sha256
else
  shasum -a 256 -c marmita-backup-seguro.zip.sha256
fi
```

Para comprovar o resultado, informe o SHA-256, o resultado da verificação da **cópia externa** e a última linha do relatório de restauração. Mantenha o ZIP, senhas e chaves em local privado.

## Sequência de publicação proposta

1. Conferir o resultado da recuperação e a data do backup. Se o banco recebeu vendas desde a cópia, obter e validar um novo ponto de recuperação antes do corte. Registrar o deployment que atende ao domínio imediatamente antes da alteração.
2. Homologar Google e Meta com conta e número autorizados. Confirmar as variáveis por ambiente e o vínculo da empresa. Para testar a fila no Preview, usar banco e callback de homologação isolados.
3. Apresentar as evidências e obter autorização do proprietário para migrations, merge e deploy. Manter o domínio e as variáveis de produção existentes.
4. Após autorização, confrontar novamente o journal. O ensaio validou apenas 0024, 0025 e 0026, em transação única com o journal. Uma falha antes do commit reverteu as três e a reexecução preservou os 27 registros.
5. Integrar o PR na `main` e acompanhar exclusivamente o deployment de produção do **marmita-connect10**. Conferir o SHA promovido, os quatro indicadores, as seis rotas, o login, o webhook e a saúde do deployment no domínio original.
6. Se a versão do aplicativo falhar, voltar ao deployment registrado. A compatibilidade dos contratos da versão anterior foi ensaiada no PostgreSQL isolado. Se houver comprometimento de dados, restaurar isoladamente e conciliar vendas posteriores ao backup antes de decidir sobre o banco real.
