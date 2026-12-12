# Cesar Augusto — Painel de Monitoramento

Painel local para abrir todo dia no trabalho: faz login sozinho no [Ravex](https://longopercurso.sistema.ravex.com.br/login),
entra em Monitoramento, exporta a planilha, e mostra tudo num dashboard com mapa em
tempo real das cargas/caminhões. Também serve como launcher rápido (Outlook, planilhas
fixas, pastas, etc), com uma tela de senha antes de entrar.

Por padrão roda **inteiramente no seu PC** - os dados da empresa e suas senhas nunca saem da
sua máquina, exceto para o próprio Ravex. Também dá pra hospedar com Docker (veja
[Docker e nuvem](#docker-e-nuvem)).

## Estrutura do projeto

```
GOD/
├── automation/          # Playwright: navegador.js (proxy, SSL, retry) + exportação do Ravex
├── server/
│   ├── middleware/        # Autenticação (sessão/cookie do painel)
│   ├── routes/             # Rotas HTTP (auth, config, mapTiles, settings, cabotagem...)
│   ├── services/            # Regras de negócio (settings, excel, geocoding, rotas, picker,
│   │                          config, emailTemplate, emailSender, agendadorRavex, rede...)
│   └── index.js             # Ponto de entrada do servidor
├── public/               # Frontend (HTML/CSS/JS puro, sem build)
│   ├── login.html           # Tela de senha (primeiro acesso cria a senha)
│   ├── index.html            # Página inicial ("modo gamer")
│   ├── dashboard.html         # Monitoramento (KPIs, tabela)
│   ├── mapa.html               # Mapa em tempo real
│   ├── cabotagem.html            # Atividades, busca de SPE, verificação diária, e-mails
│   ├── notas.html                 # Anotações e agenda
│   ├── settings.html               # E-mail, colunas, horário, credenciais, senha e atalhos
│   ├── vendor/                      # Leaflet e topojson (locais, sem CDN)
│   └── data/br-states-topo.json     # Fronteiras dos estados (mapa) - dado estático
├── config.json           # E-mail, colunas e horário (tela de Configurações; não vai pro git)
├── config.example.json   # Modelo do config.json
├── config/
│   ├── launcher.example.json  # Modelo de atalhos (vai pro git)
│   ├── launcher.json           # Seus atalhos de verdade (não vai pro git)
│   ├── columnMap.json           # Mapeamento manual de colunas (se você ajustou algum)
│   ├── cabotagemConfig.json      # Config da verificação diária (não vai pro git)
│   └── secrets.json                # Credenciais do Ravex + hash da senha do painel (não vai pro git)
├── data/
│   ├── downloads/         # Planilhas baixadas do Ravex (não vai pro git)
│   └── cache/               # Dados já processados/geocodificados (não vai pro git)
├── outlook/               # Ponte com o Outlook do Windows (Python, chamada pelo painel)
├── Dockerfile, docker-compose.yml
├── scripts/               # Scripts .bat de instalação e atalho
└── docs/
    └── comandos-instalacao.txt  # Lista dos comandos de instalação, pra referência manual
```

## Primeira vez usando (nesse PC)

1. Instale o [Node.js](https://nodejs.org) e o [Python](https://python.org) (versões
   recentes) se ainda não tiver.
2. Dê 2 cliques em **`scripts\instalar-tudo.bat`** - o instalador único: baixa as
   dependências do servidor, o navegador do Playwright, e prepara a integração com o
   Outlook, tudo numa vez só. (Os comandos que ele roda por baixo estão listados em
   `docs/comandos-instalacao.txt`, caso queira rodar algum na mão ou entender o que
   acontece.)
3. Dê 2 cliques em `scripts\abrir-painel.bat`. Na primeira vez, a tela de login vai
   pedir pra você **criar uma senha de acesso ao painel** (isso protege o painel de
   quem passar na sua mesa - sem essa senha, nada abre).
4. Vá em **Configurações** (⚙️ no menu) e preencha o e-mail/senha do Ravex, e
   cadastre seus atalhos (Outlook, planilhas, pastas). Isso também dá pra editar
   depois, a qualquer momento, sem mexer em arquivo nenhum.

> Se preferir editar arquivo em vez da tela: `config/secrets.json` guarda as
> credenciais do Ravex (crie a partir de `.env.example` → `.env` como alternativa
> - veja abaixo) e `config/launcher.json` guarda os atalhos.

## Uso do dia a dia

Dê 2 cliques em `scripts\abrir-painel.bat` (ou crie um atalho dele na Área de
Trabalho - clique direito → Enviar para → Área de trabalho). Ele:

1. Liga o servidor local (se ainda não estiver ligado);
2. Abre o painel numa janela "de app" (sem barra de endereço), estilo Steam Big Picture;
3. Pede sua senha do painel antes de mostrar qualquer coisa.

Na tela inicial, clique em **"Atualizar monitoramento"** para o robô logar no Ravex,
abrir Monitoramento e baixar a planilha automaticamente. Isso também roda sozinho a
cada 10 minutos enquanto o servidor estiver ligado - dá pra mudar o intervalo, ou marcar um
horário fixo por dia, em **Configurações → Robô do Ravex**.

- **Dashboard**: KPIs (total, em trânsito, entregues, atrasados) + tabela completa
  (cavalo, carreta, motorista, transportadora, datas...), com busca. Clique numa
  linha pra expandir e ver **todas** as colunas originais da planilha, incluindo o
  que vier vinculado da Situação Cadastral e da Alocação.
- **Mapa**: posição atual de cada carga, atualizando junto com os dados. Buscar por
  uma Programação de Transporte (na home ou no mapa) destaca esse caminhão (anel
  dourado) e esconde os demais, traça a rota até o destino, mostra a distância/tempo
  restante e abre um painel do lado com **todas** as informações da carga (cavalo,
  carreta, motorista, transportadora, mais tudo que vier dos outros relatórios).
- **Configurações**: e-mail do relatório (destino, assunto e texto), colunas do Ravex,
  horário do robô, credenciais do Ravex, senha do painel, mapeamento de colunas e
  o gerenciador de atalhos (nome, ícone e caminho - com botões "Procurar
  arquivo"/"Procurar pasta" que abrem o seletor nativo do Windows, então você nunca
  precisa digitar o caminho na mão).
- **Cabotagem**: histórico de tudo que o painel já fez, configuração do horário de
  atualização, busca de SPE por planilha, verificação diária automática e busca de
  e-mails. Veja a seção própria abaixo.

Pra sair (ex: antes de sair da mesa), clique no ⏻ no canto superior direito.

> **Sobre o mapa:** o relatório de Monitoramento não traz mais coordenadas precisas,
> mas o relatório **Informações do Veículo** traz - o painel cruza os dois pela
> SPE/Programação de Transporte e usa a coordenada exata sempre que disponível (veja
> "Duas planilhas" abaixo). Quando a posição é exata, aparece um selo **📍 precisa**
> no mapa. As fronteiras dos estados aparecem como uma linha bem fraca, só pra dar
> referência visual.

## Como a automação funciona

`automation/ravexClient.js` usa o [Playwright](https://playwright.dev) pra controlar um
navegador de verdade, numa única sessão logada: login → busca "monitoramento" no menu
→ exporta → depois abre, direto pela URL, mais três relatórios e exporta cada um -
**Informações do Veículo**, **Situação Cadastral** e **Alocação/Programação de
Transporte**. Cada exportação extra é isolada: se uma falhar, as outras (e o
Monitoramento) continuam normalmente. Os arquivos vão pra `data/downloads/`
(`latest.xlsx`, `veiculos-latest.xlsx`, `situacao-latest.xlsx`, `alocacao-latest.xlsx`).

### Quatro planilhas, uma junção

- **Monitoramento** (`latest.xlsx`): origem, destino, status, posição atual, cavalo
  (placa), carreta - a base de tudo.
- **Informações do Veículo** (`veiculos-latest.xlsx`): SPE/Programação de Transporte
  na coluna **G** e coordenadas geográficas na coluna **I** (formato
  `-25.09380 , -50.20050`) - colunas F/G/H vêm mescladas no cabeçalho do Ravex, então
  a leitura é por posição de coluna, não por nome (`server/services/veiculoParser.js`).
- **Situação Cadastral** (`situacao-latest.xlsx`) e **Alocação**
  (`alocacao-latest.xlsx`): estrutura de colunas ainda não mapeada manualmente, então
  são lidas de forma genérica - o painel detecta sozinho qual coluna é a Placa (pra
  Situação Cadastral) ou a SPE (pra Alocação) e vincula automaticamente com o resto
  dos dados, mantendo todas as colunas originais (`server/services/auxReportParser.js`).
  Esses campos aparecem prefixados (ex: `[Alocação] Data Alocação`) na seção "mais
  informações" do mapa e na linha expandida do dashboard.

No reprocessamento (`server/services/pipeline.js`), pra cada linha o painel primeiro
tenta achar a coordenada exata pela SPE no relatório de veículo; só cai pra
geocodificação por texto (Nominatim) se não achar.

Se falhar, use o botão **"👁️ Ver funcionando (modo visível)"** em Configurações - ele
roda a automação de novo, mas com o navegador aparecendo na tela, pra você acompanhar
exatamente onde trava. Se ainda assim não der pra entender, um print automático da
tela no momento da falha fica salvo em `data/downloads/debug/`.

Quedas de rede (conexão caiu, timeout, HTTP 502/503/504) são tentadas de novo até 3 vezes, com
5s de intervalo, e há uma pausa de 2,5s entre uma consulta e outra. Passos que **gravam** no
Ravex/Trafegus ("Salvar", "Alocar", "Ativar") nunca são repetidos sozinhos, pra não duplicar
registro, e login recusado também não (senha errada repetida pode bloquear a conta).

## E-mail do relatório

Destino, assunto, texto e colunas ficam em **Configurações** e são gravados no `config.json`. O
texto é um template: `{{data}}`, `{{total}}`, `{{placa}}`, `{{status}}`, `{{tabela}}`... (a tela
lista todas e tem pré-visualização).

- O trecho que usa variável **da carga** é repetido pra cada carga. Este template, com 2 cargas:

  ```
  Olá,
  A placa {{placa}} está com status {{status}}.
  ```

  vira uma linha "A placa ..." pra cada uma. No assunto, os valores são juntados.
- O nome de qualquer coluna da sua planilha também vale, ex: `{{Container}}`.
- **Atraso** não existe no export do Ravex: é quanto tempo já passou da previsão de chegada.

O envio abre um rascunho no Outlook do PC. Se `SMTP_HOST` estiver no `.env`, o e-mail sai direto
por SMTP.

## Cabotagem

Aba nova, com 4 sub-abas:

- **Atividades**: histórico de tudo que o painel já fez (atualizações do Ravex,
  comandos do Outlook, verificações de cabotagem - com data/hora e se deu certo ou não),
  salvo em `data/cache/activity-log.json` (sobrevive a reinícios do servidor).
- **Buscar SPEs**: escolha qualquer planilha (ex: a programação de cabotagem que você
  recebe por e-mail), aponte com um clique qual coluna tem a SPE (e, se quiser, uma
  coluna de data pra filtrar), e o painel cruza cada SPE com os dados mais recentes do
  Ravex - mostra se está alocada, status, origem/destino, cavalo/carreta etc. Dá pra
  exportar o resultado numa planilha nova.
- **Verificação diária**: configura uma vez (pasta do Outlook + filtro de assunto
  opcional + qual coluna é a SPE/qual é a data) e, a partir daí, toda vez que o painel
  abrir, ele confere sozinho se já rodou hoje - se não, busca o e-mail mais recente
  dessa pasta com uma planilha em anexo, filtra pela data de hoje, cruza as SPEs com o
  Ravex (mesma lógica da busca acima) e deixa uma planilha pronta em
  `data/downloads/cabotagem-resultado_<data>.xlsx`, pra você conferir e enviar por
  e-mail. Também dá pra clicar em "Rodar agora" a qualquer momento.
- **E-mails**: busca e-mails numa pasta do Outlook por palavra-chave (assunto ou
  corpo) - por exemplo "programação, cabotagem" - e lista assunto/remetente/data/se
  tem anexo.

> Isso usa a automação local do Outlook (`outlook/cli.py`, comandos `buscar-anexo` e
> `buscar-emails`) - ou seja, é o
> **Outlook instalado no Windows**, não o Outlook Web. Uma integração com o Outlook
> Web/Microsoft Graph exigiria cadastrar um aplicativo no Azure AD da empresa e pedir
> permissão de acesso ao e-mail - bem mais complexo, e provavelmente precisaria da
> aprovação do TI. Se um dia isso for necessário, dá pra revisitar.

## Notas

Aba livre pra anotação e agenda, tipo um Notion bem simples (`data/notas.json` -
nunca vai pro Git, é conteúdo seu):

- **Notas**: lista de notas do lado esquerdo, editor do lado direito (título +
  texto livre). Cria, edita e exclui.
- **Agenda**: lista de lembretes/tarefas com data opcional e caixinha de marcar
  feito - os concluídos ficam riscados e vão pro fim da lista.

## Se as colunas da planilha tiverem nomes diferentes

O sistema tenta reconhecer as colunas automaticamente (`server/services/excelParser.js`,
constante `FIELD_KEYWORDS`) por palavras-chave, então pequenas variações no nome do
cabeçalho (ex: "Posição Atual" vs "Posição atual do veículo") já são cobertas. Se uma
coluna não for reconhecida - ou for reconhecida errada -, ajuste em **Configurações →
Mapeamento de colunas** (sem precisar mexer em código), ou adicione a palavra-chave
certa em `FIELD_KEYWORDS`.

> Cuidado ao adicionar palavra-chave nova: prefira termos completos a abreviações
> curtas. Uma keyword como `"eta"` parece segura, mas bate por substring dentro de
> "carr**eta**" e rouba a coluna errada - foi exatamente esse bug que corrigimos aqui.
> Cada campo agora tem uma lista `exclude` opcional pra resolver colisões assim (ex:
> `placa` exclui cabeçalhos que contenham "carreta"/"reboque").

## Segurança

- A tela de login exige uma senha (hash com salt via `scrypt`, nunca guardada em
  texto puro) antes de mostrar qualquer coisa do painel. A sessão é derrubada toda
  vez que o servidor reinicia - ou seja, abrir o painel de manhã sempre pede senha.
- `config/secrets.json` (credenciais do Ravex + hash da senha do painel) e
  `config/launcher.json` (seus atalhos, com caminhos locais) **nunca** vão pro
  GitHub - estão no `.gitignore`. Só os arquivos `.example`/template são versionados.
- `.env` continua funcionando como alternativa/fallback pras credenciais do Ravex,
  mas também nunca é commitado.
- No PC, o servidor só escuta em `127.0.0.1` (localhost) - ninguém na rede consegue acessar.
- `config.json` não guarda senha nenhuma; a do SMTP fica só no `.env`.
- O seletor de arquivo/pasta (Configurações → atalhos) abre uma caixa de diálogo
  nativa do Windows via PowerShell - só mostra a janela, quem escolhe o caminho é
  você, na hora.
- O botão de abrir programas só executa caminhos que **você** cadastrou localmente
  em `config/launcher.json`, nunca um caminho vindo de fora.
- Geocodificação usa o [Nominatim](https://nominatim.org) (OpenStreetMap) e o cálculo
  de rota usa o servidor de demonstração do [OSRM](https://project-osrm.org) - ambos
  gratuitos e sem chave, com uso respeitando o limite de ~1 req/seg deles. Resultados
  ficam em cache em `data/cache/` pra não repetir buscas.
- As fronteiras dos estados no mapa vêm de um TopoJSON simplificado de domínio público
  ([gist de ppKrauss](https://gist.github.com/ppKrauss/0c33364240e841fa23e78b21005f792c)),
  já salvo localmente em `public/data/br-states-topo.json` (8KB). O Leaflet e o
  `topojson-client` também são servidos pelo próprio painel (`public/vendor/`), sem CDN.
- `npm audit` mostra uma vulnerabilidade moderada indireta (via `uuid`, dependência do
  `exceljs`) sem correção estável disponível ainda; risco baixo pro uso deste projeto
  (não expõe rede, uso pessoal).

## Rede da empresa (proxy, antivírus, firewall)

- **Mapa:** o navegador pede o fundo do mapa pro próprio painel (`/api/map-tiles/...`), e quem
  busca lá fora é o servidor. Isso resolve bloqueio aplicado ao *navegador*; se o firewall bloquear
  o *PC inteiro*, configure `PROXY_SERVER` ou hospede o painel fora da rede. Sem o fundo, os
  caminhões e as fronteiras dos estados continuam aparecendo.
- **Fornecedor do mapa:** o CARTO passou a exigir chave em 2026 (sem ela, todo quadrado vem com
  "API KEY REQUIRED"). O padrão agora é o OpenStreetMap; com `CARTO_API_KEY` volta o visual antigo.
- **Proxy:** `PROXY_SERVER`, `PROXY_USERNAME` e `PROXY_PASSWORD` no `.env`. O mapa e o geocoding
  só suportam autenticação básica (não NTLM/Kerberos).
- **Certificado:** `IGNORE_SSL_ERRORS=true` (padrão no PC) aceita o certificado trocado pelo
  antivírus. Use `false` em qualquer outra rede.

## Docker e nuvem

```
copy .env.example .env      (preencha; APP_PASSWORD é obrigatória)
docker compose up -d --build
```

No Render/Railway, crie um serviço a partir do repositório (eles detectam o `Dockerfile`) e
cadastre as variáveis do `.env.example` no painel deles - no mínimo `APP_PASSWORD`,
`RAVEX_USERNAME` e `RAVEX_PASSWORD`. A porta vem da variável `PORT` deles.

Antes de hospedar fora: isso coloca dados internos e a senha do Ravex num servidor de terceiros.
Combine com o TI da empresa.

O que **não** funciona fora do Windows: Outlook (use SMTP), seletor de arquivo nativo, atalhos e,
por consequência, escolher a planilha do Status Diário pela tela.

Limites do plano gratuito do Render: 512MB de memória (pouco pro Chromium), dorme após 15 minutos
sem acesso (o robô agendado não roda dormindo), apaga os arquivos a cada reinício (o `config.json`
volta ao padrão) e bloqueia SMTP nas portas 25, 465 e 587. Pra uso diário, prefira um plano com
disco persistente montado em `/app/config` e `/app/data`.

## Publicando no GitHub

O projeto tem `git init` feito e commits locais nesta máquina - isso é tudo que dá
pra fazer sem você. Faltam duas coisas que só você pode fazer, porque exigem sua
conta do GitHub:

1. **Criar o repositório vazio** em github.com (Novo repositório → não marque
   "adicionar README" pra não conflitar com o que já existe aqui) e me passar a URL
   (ex: `https://github.com/seu-usuario/painel-cesar-augusto.git`).
2. **Autenticar uma vez**: quando o `git push` rodar, o Git Credential Manager (já
   instalado nesta máquina) vai abrir uma janela do navegador pedindo pra você
   logar no GitHub. Só acontece na primeira vez - depois fica salvo.

Com a URL em mãos, rode (ou peça pra eu rodar):

```
git remote add origin <url-do-seu-repositorio>
git push -u origin main
```

Confira antes com `git status` que `.env`, `config.json`, `config/secrets.json` e
`config/launcher.json` não aparecem na lista (devem estar
ignorados). Nunca force a inclusão deles.
