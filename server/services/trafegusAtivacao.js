const path = require('path');
const fs = require('fs');
const { getTrafegusCredentials } = require('./settings');
const activityLog = require('./activityLog');
const { abrirNavegador, novoContexto, abrirPaginaComRetry, pausaEntreConsultas } = require('../../automation/navegador');

// ATENCAO: assim como a alocacao no Ravex, esta automacao mexe de verdade no
// Trafegus (ativa o rastreador de placas reais). Testada passo a passo
// contra o site real (login, limpar Embarcador/Transportador, "Plano de GR",
// busca de veiculo por placa, popup de confirmacao e clique em "Ativar") -
// ver commits/sessao de testes pra detalhes de cada ajuste. Roda com o
// navegador visivel por padrao (headless:false); o usuario pode escolher
// rodar escondido (opts.headless=true) pela sub-aba "Ativar no Trafegus".

const LOGIN_URL = 'https://seara.trafegus.com.br/trafegusweb/public/login';
const CADASTRO_URL = 'https://seara.trafegus.com.br/trafegusweb/public/solicitacaomonitoramento/cadastro';
const CODIGO_FIXO = '679'; // valor informado pelo usuario - "digitar 679" no campo viag_pgpg_codigo

const state = {
  running: false,
  log: [],
  lastResult: null,
};

function pushLog(message) {
  state.log.push({ time: new Date().toISOString(), message });
  if (state.log.length > 300) state.log.shift();
}

// tira espaco (inclusive no final) - o usuario foi explicito que isso quebra a busca no Trafegus
function limparPlaca(placa) {
  return String(placa || '').trim().replace(/\s+/g, '');
}

// clica em qualquer "x" de limpar select2 que estiver REALMENTE visivel na
// tela, ate nao sobrar nenhum - usado tanto pra limpar Embarcador/
// Transportador no inicio quanto pro campo do veiculo entre uma placa e a
// proxima (o formulario e um wizard de 15 passos com campos de todos os
// passos no DOM ao mesmo tempo, entao so mexe no que estiver visivel)
async function limparCamposVisiveis(page, log, descricao) {
  let limpos = 0;
  for (let tentativas = 0; tentativas < 8; tentativas++) {
    const candidatos = page.locator('.select2-selection__clear');
    const total = await candidatos.count();
    let alvo = null;
    for (let i = 0; i < total; i++) {
      if (await candidatos.nth(i).isVisible().catch(() => false)) {
        alvo = candidatos.nth(i);
        break;
      }
    }
    if (!alvo) break;
    await alvo.click();
    try {
      await alvo.waitFor({ state: 'hidden', timeout: 2000 });
    } catch {
      // nao sumiu no tempo esperado - o loop reavalia do zero na proxima volta
    }
    await page.waitForTimeout(300);
    limpos++;
  }
  log(limpos > 0 ? `${descricao}: ${limpos} campo(s) limpo(s).` : `${descricao}: nenhum campo pré-preenchido visível.`);
  if (limpos > 0) {
    // o site reabre a lista de opcoes ao limpar (em vez de so esvaziar o
    // campo) - clica fora, num titulo estavel da pagina, pra fechar
    // qualquer dropdown que tenha ficado aberto antes de seguir
    await page.getByText('Solicitação de Monitoramento', { exact: false }).first().click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(400);
  }
  return limpos;
}

// escolhe um valor num campo select2 do Trafegus: clica pra abrir, digita,
// espera a lista carregar, e da Enter pra selecionar o primeiro resultado
// tenta preencher ate 3 vezes, conferindo no final se o campo realmente
// mudou de "Selecione" - o carregamento desse site varia demais de
// velocidade (a mesma sequencia de espera pega umas vezes e falha outras),
// entao em vez de tentar acertar o tempo perfeito, verifica o resultado de
// verdade e tenta de novo do zero se nao confirmou
async function preencherSelect2(page, containerId, valor, log, tentativasMax = 3, esperaCarregarMs = 18000) {
  for (let tentativa = 1; tentativa <= tentativasMax; tentativa++) {
    await preencherSelect2Uma(page, containerId, valor, log, esperaCarregarMs);
    const campo = page.locator(`#${containerId}`);
    const textoAtual = ((await campo.textContent().catch(() => '')) || '').trim();
    if (textoAtual && textoAtual !== 'Selecione') return;
    if (tentativa < tentativasMax) {
      log(`${containerId}: não confirmou na tentativa ${tentativa} - tentando de novo...`);
      await page.keyboard.press('Escape').catch(() => {});
      // pausa maior antes de tentar de novo - com varias abas rodando em
      // paralelo, uma pausa curta reabria/redigitava o campo em cima de
      // uma resposta que ainda estava a caminho, em vez de so esperar mais
      await page.waitForTimeout(1500);
    }
  }
  log(`${containerId}: não consegui confirmar a seleção após ${tentativasMax} tentativa(s).`);
}

async function preencherSelect2Uma(page, containerId, valor, log, esperaCarregarMs = 18000) {
  const campo = page.locator(`#${containerId}`);
  await campo.click();
  await page.waitForTimeout(300);
  // o select2 abre um campo de busca escondido (dx ou padrao select2) - o
  // padrao do select2 e um input.select2-search__field visivel apos o clique
  const busca = page.locator('.select2-search__field, .select2-search input').last();
  await busca.fill(String(valor));

  // a lista de resultados desse campo especifico tem um id previsivel
  // (select2-<nome>-results) - usar ISSO em vez de ".select2-results__option"
  // solto na pagina inteira evita pegar sobra de OUTRO campo select2 que
  // ainda esteja no DOM (esse wizard de 15 passos deixa varios no ar ao
  // mesmo tempo)
  const resultsId = containerId.replace(/-container$/, '-results');
  const listaResultados = page.locator(`#${resultsId}`);
  // o proprio elemento da lista so existe no DOM depois que o dropdown abre
  // de verdade - espera ele existir antes de checar o que tem dentro.
  // timeouts aqui sao generosos de proposito: com varias abas rodando em
  // paralelo (uma por placa), a mesma pagina/rede fica mais lenta que
  // rodando sozinha, e uma espera curta demais fazia o codigo desistir
  // cedo demais e sair reabrindo/reditando o campo sem necessidade (o
  // usuario via isso como "fica tirando a placa e colocando de novo").
  try {
    await listaResultados.waitFor({ state: 'attached', timeout: 6000 });
  } catch {
    // nao apareceu - segue mesmo assim, os proximos waits tratam isso
  }

  // duas fases, porque o select2 espera um pouco (debounce) antes de disparar
  // a busca de verdade: 1) espera QUALQUER coisa aparecer na lista (resultado
  // real, "nao encontrado" ou o proprio "Buscando...") - sem isso, se a gente
  // so espera "Buscando..." sumir e ele ainda nem apareceu, a espera passa na
  // hora (elemento inexistente conta como "escondido") e o Enter sai cedo
  // demais, antes da resposta chegar. 2) SE o que apareceu foi "Buscando...",
  // so ai espera ele sumir de verdade antes de confirmar.
  const algumaCoisa = listaResultados.locator('.select2-results__option, .select2-results__message');
  try {
    await algumaCoisa.first().waitFor({ state: 'visible', timeout: 7000 });
  } catch {
    // nada apareceu a tempo - segue mesmo assim pra proxima fase
  }
  const buscando = listaResultados.locator('.select2-results__message', { hasText: 'Buscando' });
  if (await buscando.count() > 0) {
    try {
      await buscando.first().waitFor({ state: 'hidden', timeout: esperaCarregarMs });
    } catch {
      // ainda "buscando" apos o tempo todo - segue mesmo assim, quem chama confere "nao encontrado" depois
    }
  }
  // alem do "Buscando..." do select2, o site tem uma tela de carregamento
  // GERAL (#mainLoadingScreen, cobre a pagina toda) que tambem pode estar
  // ativa durante a chamada - se ela ainda estiver visivel, um clique no
  // resultado pode ser interceptado por ela. espera sumir tambem.
  try {
    await page.locator('#mainLoadingScreen').waitFor({ state: 'hidden', timeout: 8000 });
  } catch {
    // nao achou ou nao sumiu a tempo - segue mesmo assim
  }
  await page.waitForTimeout(500);

  // clica direto no resultado em vez de confiar no Enter - o Enter depende
  // do select2 ter sincronizado certinho qual item esta "ativo" pelo
  // teclado, e isso as vezes nao confirma (dropdown ficava aberto, nada
  // selecionado). tenta o destacado primeiro; se por algum motivo nenhum
  // resultado estiver marcado como destacado, cai pro primeiro resultado
  // real da lista (que nao seja mensagem tipo "Buscando..."); Enter e o
  // ultimo recurso, so se nao achar nenhum item clicavel de jeito nenhum.
  let alvo = listaResultados.locator('.select2-results__option--highlighted, .select2-results__option[aria-selected="true"]').first();
  if (!(await alvo.count() > 0 && await alvo.isVisible().catch(() => false))) {
    alvo = listaResultados.locator('.select2-results__option:not(.select2-results__message)').first();
  }
  if (await alvo.count() > 0 && await alvo.isVisible().catch(() => false)) {
    try {
      await alvo.click({ timeout: 8000 });
    } catch {
      // o cabecalho fixo do site pode brigar com o scroll automatico do
      // Playwright (fica subindo/descendo tentando achar um angulo livre) -
      // se o clique normal nao resolver rapido, forca o clique direto nas
      // coordenadas do elemento, sem esperar ele ficar 100% "estavel"
      log(`${containerId}: clique normal não resolveu rápido - tentando clique forçado...`);
      await alvo.click({ force: true, timeout: 8000 }).catch(() => {});
    }
  } else {
    await busca.press('Enter');
  }
  // espera de verdade o campo terminar de refletir a selecao (nome
  // aparecer no lugar de "Selecione") em vez de um tempo fixo curto - quem
  // chama (preencherSelect2) confere logo em seguida, e uma espera curta
  // demais aqui fazia parecer que falhou quando na verdade so estava
  // atrasado (mais provavel ainda com varias abas rodando em paralelo)
  const campoPai = page.locator(`#${containerId}`);
  try {
    await campoPai.filter({ hasNotText: 'Selecione' }).waitFor({ state: 'visible', timeout: 4000 });
  } catch {
    // ainda nao confirmou visualmente - quem chama (preencherSelect2) decide se tenta de novo
  }
  await page.waitForTimeout(300);

  // rede de seguranca: se por qualquer motivo isso nao confirmou (dropdown
  // continua aberto), fecha com Escape - sem isso, o dropdown aberto acaba
  // bloqueando o clique no PROXIMO campo (foi o que travou um teste anterior).
  // MAS: so faz isso se nao tiver nenhuma caixa de confirmacao (bootbox) na
  // tela - o Escape fecha/cancela o bootbox tambem (ele escuta Escape pra
  // fechar), e selecionar o veiculo pode abrir o bootbox quase junto com o
  // dropdown fechando, entao um Escape as cegas aqui podia cancelar a caixa
  // de "Deseja Ativar?" antes de quem chamou nem checar que ela apareceu.
  if (await page.locator('.select2-container--open').count() > 0 && await page.locator('.bootbox-body').count() === 0) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
}

/**
 * Faz TODO o processo de uma placa numa aba propria: abre a solicitacao de
 * monitoramento do zero, limpa Embarcador/Transportador, preenche "Plano de
 * GR" (679), busca o veiculo pela placa, confere o resultado (nao
 * encontrado / ja ativo / precisa ativar) e clica em Ativar se precisar.
 * Cada aba e independente - so a placa buscada muda entre elas.
 */
async function processarPlacaEmAba(page, placa, log, esperaCarregarMs = 60000) {
  log(`[${placa}] Abrindo solicitação de monitoramento...`);
  await abrirPaginaComRetry(page, CADASTRO_URL, log);
  await page.waitForTimeout(1500);

  await limparCamposVisiveis(page, (m) => log(`[${placa}] ${m}`), 'Limpando Embarcador e Transportador pré-preenchidos (se houver)');

  // antes do campo "Plano de GR" ficar clicavel de verdade, precisa clicar
  // nesse icone (selo com "podcast" dentro de um circulo) que fica acima
  // dele no formulario - confirmado pelo usuario direto na tela real
  log(`[${placa}] Clicando no ícone acima do campo "Plano de GR"...`);
  await page.locator('.center-block.text-center:has(.fa-podcast)').first().click({ timeout: 5000 }).catch((err) => {
    log(`[${placa}] Aviso: não encontrei/cliquei o ícone do podcast (${err.message}) - seguindo mesmo assim.`);
  });
  await page.waitForTimeout(300);

  log(`[${placa}] Preenchendo código ${CODIGO_FIXO} em "Plano de GR"...`);
  await preencherSelect2(page, 'select2-viag_pgpg_codigo-container', CODIGO_FIXO, (m) => log(`[${placa}] ${m}`));

  log(`[${placa}] Buscando veículo (esperando até ${Math.round(esperaCarregarMs / 1000)}s pra carregar)...`);
  await preencherSelect2(page, 'select2-viag_veiculo_transportador-container', placa, (m) => log(`[${placa}] ${m}`), 3, esperaCarregarMs);

  // espera parada de 10s logo apos selecionar a placa, antes de conferir
  // qualquer coisa - pedido explicito do usuario, da tempo do site
  // processar a selecao (validar rastreador etc.) com folga
  log(`[${placa}] aguardando 10s pra dar tempo do site processar...`);
  await page.waitForTimeout(10000);

  const debugDir = path.resolve(__dirname, '../../data/downloads/debug');
  fs.mkdirSync(debugDir, { recursive: true });

  const naoEncontrado = page.locator('li.select2-results__message', { hasText: 'Nenhum resultado encontrado' });
  if (await naoEncontrado.count() > 0) {
    log(`${placa}: não encontrada no Trafegus.`);
    await page.keyboard.press('Escape');
    return { status: 'nao_encontrado', mensagem: 'Placa não encontrada no Trafegus.' };
  }

  // depois de selecionar o veiculo, o site pode disparar uma segunda
  // chamada (validando se tem rastreador inativo) que mostra a tela de
  // carregamento geral de novo antes do bootbox aparecer - espera ela
  // sumir mais uma vez antes de checar o popup
  try {
    await page.locator('#mainLoadingScreen').waitFor({ state: 'hidden', timeout: 8000 });
  } catch {
    // nao achou ou nao sumiu a tempo - segue mesmo assim
  }

  // se o veiculo tiver rastreador(es) inativo(s), o Trafegus abre uma caixa
  // de confirmacao (bootbox) perguntando "Deseja Ativar?" - seletores
  // exatos confirmados pelo usuario contra o site real. da bastante tempo
  // pra ela carregar - a chamada que confere o rastreador pode demorar.
  // ESSE CHECK VEM ANTES DO PRINT DE DIAGNOSTICO DE PROPOSITO: um print de
  // pagina inteira demora pra renderizar/compor, e deixar ele no meio do
  // caminho atrasava demais essa checagem sensivel a tempo. .first() e
  // essencial: se sobrar mais de um ".bootbox-body" no DOM, o Playwright
  // recusa fazer waitFor/click num locator com mais de um elemento (erro
  // de "modo estrito") - sem o .first() isso virava um falso "não apareceu".
  const bootboxMsg = page.locator('.bootbox-body:visible').first();
  let apareceu = false;
  try {
    await bootboxMsg.waitFor({ state: 'visible', timeout: 15000 });
    apareceu = true;
  } catch (err) {
    apareceu = false;
    log(`${placa}: popup não confirmado como visível (${err.message.split('\n')[0]}).`);
  }

  let resultadoPlaca;
  if (apareceu) {
    const textoMsg = ((await bootboxMsg.textContent()) || '').trim();
    log(`${placa}: caixa de confirmação apareceu - "${textoMsg}"`);
    await page.locator('button[data-bb-handler="confirm"]:visible').first().click();
    await page.waitForTimeout(1000);
    const agora = new Date();
    const horario = agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    log(`${placa}: rastreador ativado no Trafegus às ${horario}.`);
    resultadoPlaca = {
      status: 'ativado',
      mensagem: `Rastreador ativado no Trafegus às ${horario}. Espere uns 15 minutos e verifique novamente no Ravex antes de cobrar posição.`,
      ativadoEm: agora.toISOString(),
    };
  } else {
    log(`${placa}: já está ativo pelo Trafegus (nada pra ativar).`);
    resultadoPlaca = { status: 'ja_ativo', mensagem: 'Rastreador já está ativo pelo Trafegus.' };
  }

  // print de diagnostico por ultimo, so pra registro - nao atrapalha mais
  // nenhuma checagem sensivel a tempo
  const diagShot = path.join(debugDir, `diag_apos_selecionar_veiculo_${placa}_${Date.now()}.png`);
  await page.screenshot({ path: diagShot, fullPage: true }).catch(() => {});
  log(`${placa}: print de diagnóstico salvo em ${diagShot}`);

  return resultadoPlaca;
}

/**
 * Ativa uma lista de placas no Trafegus. Faz login UMA VEZ, e depois abre
 * uma aba por placa (todas no mesmo contexto/sessao ja autenticada) rodando
 * o processo completo em paralelo - so muda a placa buscada em cada aba.
 *
 * Devolve um mapa { placa: { status, mensagem } } - status e um de:
 *   'ativado'        - encontrou e clicou em ativar
 *   'ja_ativo'        - encontrou mas nao apareceu nada pra ativar (ja estava ativo)
 *   'nao_encontrado'  - Trafegus nao achou essa placa
 *   'erro'            - alguma excecao especifica dessa placa (nao para as outras)
 */
async function executarAtivacao(placasBrutas, onProgress, opts = {}) {
  const log = (msg) => {
    console.log(`[trafegus] ${msg}`);
    if (onProgress) onProgress(msg);
  };

  const placas = [...new Set(placasBrutas.map(limparPlaca).filter(Boolean))];
  const resultado = {};

  const { username, password } = getTrafegusCredentials();
  if (!username || !password) {
    return { ok: false, error: 'Credenciais do Trafegus não configuradas. Preencha em Configurações.' };
  }
  if (placas.length === 0) return { ok: false, error: 'Nenhuma placa válida informada' };

  // quanto tempo esperar a busca de cada placa carregar antes de desistir -
  // configuravel pelo usuario porque umas placas carregam rapido e outras
  // demoram bem mais; 60s (1 minuto) e o padrao "normal"
  const esperaPlacaMs = Number.isFinite(opts.esperaPlacaMs) && opts.esperaPlacaMs > 0 ? opts.esperaPlacaMs : 60000;

  // por padrao roda visivel (headless:false) pra dar pra acompanhar - o
  // usuario pode escolher esconder a janela (headless:true) pra continuar
  // usando o computador livremente enquanto roda
  const browser = await abrirNavegador({ headless: Boolean(opts.headless) });
  const context = await novoContexto(browser, { userAgent: null });
  const loginPage = await context.newPage();

  try {
    log('Fazendo login no Trafegus...');
    await abrirPaginaComRetry(loginPage, LOGIN_URL, log);
    await loginPage.fill('#usua_login', username);
    await loginPage.fill('#usua_senha', password);
    await loginPage.locator('#usua_senha').press('Enter');
    await loginPage.waitForLoadState('networkidle', { timeout: 60000 });
    await loginPage.close();

    log(`Login feito - processando ${placas.length} placa(s) uma por vez (uma guia por placa, fechando antes de abrir a próxima)...`);

    // SEQUENCIAL, nao paralelo: abrir varias guias de uma vez com o mesmo
    // login sobrecarrega e ja disparou bloqueio do Cloudflare numa tentativa
    // anterior. agora e um passo de cada vez - abre a guia, processa a
    // placa inteira, fecha, so ai abre a proxima guia pra proxima placa.
    for (const [indice, placa] of placas.entries()) {
      await pausaEntreConsultas(indice, log);
      const page = await context.newPage();
      try {
        resultado[placa] = await processarPlacaEmAba(page, placa, log, esperaPlacaMs);
      } catch (err) {
        log(`${placa}: erro - ${err.message}`);
        const debugDir = path.resolve(__dirname, '../../data/downloads/debug');
        fs.mkdirSync(debugDir, { recursive: true });
        const shot = path.join(debugDir, `falha_trafegus_${placa}_${Date.now()}.png`);
        await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
        resultado[placa] = { status: 'erro', mensagem: `${err.message} — print salvo em ${shot}` };
      } finally {
        await page.close().catch(() => {});
      }
    }

    log('Concluído.');
    return { ok: true, resultado };
  } catch (err) {
    log(`Erro no login/preparação: ${err.message}`);
    return { ok: false, error: err.message, resultado };
  } finally {
    await browser.close();
  }
}

function iniciarAtivacao(placas, opts = {}) {
  if (state.running) return { ok: false, error: 'Já existe uma ativação em andamento' };

  state.running = true;
  state.log = [];
  state.lastResult = null;

  executarAtivacao(placas, pushLog, opts)
    .then((result) => {
      state.lastResult = result;
      activityLog.add({
        tipo: 'status-diario',
        titulo: result.ok ? 'Ativação no Trafegus concluída' : 'Falha na ativação do Trafegus',
        detalhe: result.ok
          ? Object.entries(result.resultado || {}).map(([p, r]) => `${p}: ${r.status}`).join('; ')
          : result.error,
        ok: result.ok,
      });
    })
    .catch((err) => {
      state.lastResult = { ok: false, error: err.message };
      activityLog.add({ tipo: 'status-diario', titulo: 'Falha na ativação do Trafegus', detalhe: err.message, ok: false });
    })
    .finally(() => {
      state.running = false;
    });

  return { ok: true, started: true };
}

function getStatus() {
  return { ...state };
}

module.exports = { iniciarAtivacao, getStatus };
