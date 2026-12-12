const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { getRavexCredentials } = require('./settings');
const activityLog = require('./activityLog');
const { abrirNavegador, novoContexto, comRetry, abrirPagina, abrirPaginaComRetry, pausaEntreConsultas } = require('../../automation/navegador');

// ATENCAO: mexe de verdade no Ravex (abre uma consulta de situacao
// cadastral pra um veiculo real). Roda com o navegador VISIVEL de proposito
// (headless:false) pra acompanhar. Construida por analogia direta com
// motoristaVerificacao.js (mesmo site, mesmo tipo de formulario) - o
// usuario NAO colou a URL exata nem confirmou os ids de "fornecedor" e
// "tipo" desta pagina especifica (so confirmou o campo "veiculoId" e disse
// "e a mesma coisa do outro"). Se a URL ou os seletores de fornecedor/tipo
// nao baterem, o erro vai mostrar isso claramente (print de diagnostico).

const LOGIN_URL = process.env.RAVEX_URL || 'https://longopercurso.sistema.ravex.com.br/login';
// /adicionar e uma rota propria (confirmado pelo usuario) - navegar direto
// pra ela ja abre o formulario, sem precisar clicar no botao "Adicionar"
const ADICIONAR_URL = 'https://longopercurso.sistema.ravex.com.br/situacao-consulta-cadastral-veiculo/adicionar';
const GRID_URL = 'https://longopercurso.sistema.ravex.com.br/situacao-consulta-cadastral-veiculo';
const LOGIN_SELECTOR = 'input[formcontrolname="username"]';
const PASSWORD_SELECTOR = 'input[formcontrolname="password"]';
const DEBUG_DIR = path.resolve(__dirname, '../../data/downloads/debug');
const EXPORT_DIR = path.resolve(__dirname, '../../data/downloads/ravex-export');
// mesmo valor da pagina de pessoa - confirmado pelo usuario direto na tela
const FORNECEDOR_PADRAO = 'Gateway Trafegus';
// tempo de espera padrao (1min30s) depois de salvar a consulta, antes de
// buscar o resultado na grade - a analise pode demorar pra aparecer. o
// usuario pediu pra isso ser configuravel, igual o tempo de espera do
// Trafegus, porque varia de dia pra dia
const ESPERA_STATUS_PADRAO_MS = 90000;

const state = {
  running: false,
  itens: [],
  log: [],
  lastResult: null,
};

function pushLog(message) {
  state.log.push({ time: new Date().toISOString(), message });
  if (state.log.length > 200) state.log.shift();
}

// so tira espaco do comeco/fim - o usuario foi explicito que e so isso
// (diferente do CPF, a placa nao e puramente numerica)
function limparPlaca(placa) {
  return String(placa || '').trim();
}

// clica na primeira sugestao da lista, restrita ao popup DESSE campo
// especifico (via aria-owns) - evita clicar em item de outro lugar da
// pagina (ex: menu lateral, que tambem usa .dx-list-item)
async function clicarPrimeiraSugestao(page, input, timeoutMs, indice = 0) {
  await page.waitForTimeout(150);
  const popupId = await input.getAttribute('aria-owns').catch(() => null);
  const lista = popupId
    ? page.locator(`#${popupId} .dx-list-item`)
    : page.locator('.dx-selectbox-popup .dx-list-item, .dx-dropdowneditor-overlay .dx-list-item');
  const item = lista.nth(indice);
  await item.waitFor({ state: 'visible', timeout: timeoutMs });
  await item.click();
}

// digita um valor de busca e clica na primeira sugestao - clique e mais
// confiavel que Enter puro (que as vezes nao confirma a selecao de verdade)
async function selecionarComBusca(page, seletorFimId, valor, log, rotulo, timeoutMs = 20000) {
  log(`Preenchendo ${rotulo}...`);
  const input = page.locator(`input[id$="${seletorFimId}"]`).first();
  await input.waitFor({ state: 'visible', timeout: 30000 });
  await input.click();
  await input.fill(String(valor));
  // folga pro debounce da busca comecar antes de procurar sugestao - sem
  // isso o codigo podia clicar num popup ainda vazio/desatualizado
  await page.waitForTimeout(800);
  try {
    await clicarPrimeiraSugestao(page, input, timeoutMs);
  } catch {
    await input.press('Enter');
  }
  await page.waitForTimeout(300);
}

// campo com poucas opcoes fixas, ja carregadas - abre e clica na opcao
// pedida (indice 0 = primeira, unica opcao usada nessa pagina)
async function selecionarPrimeiraOpcao(page, seletorFimId, log, rotulo, timeoutMs = 3000, indice = 0) {
  log(`Selecionando ${rotulo}...`);
  const input = page.locator(`input[id$="${seletorFimId}"]`).first();
  await input.waitFor({ state: 'visible', timeout: 30000 });
  await input.click();
  try {
    await clicarPrimeiraSugestao(page, input, timeoutMs, indice);
  } catch {
    for (let i = 0; i <= indice; i++) {
      await input.press('ArrowDown');
      await page.waitForTimeout(200);
    }
    await input.press('Enter');
  }
  await page.waitForTimeout(300);
}

// campo "Placa do veiculo" (id confirmado: veiculoId) - se a placa nao
// bater com nenhum veiculo, nenhuma sugestao aparece e os campos seguintes
// ficam travados (disabled) pra sempre. detecta isso explicitamente em vez
// de tentar mexer em campo desabilitado depois.
async function selecionarVeiculoPorPlaca(page, placa, log) {
  log(`Preenchendo placa do veículo (${placa})...`);
  const input = page.locator('input[id$="_veiculoId"]').first();
  await input.waitFor({ state: 'visible', timeout: 30000 });
  await input.click();
  await input.fill(String(placa));
  // essa busca demora mais que as outras pra responder - pedido explicito
  // do usuario pra esperar uns 7s antes de tentar clicar na sugestao
  await page.waitForTimeout(7000);
  try {
    await clicarPrimeiraSugestao(page, input, 20000);
    return true;
  } catch {
    log(`Placa ${placa} não encontrou nenhum veículo correspondente no Ravex.`);
    return false;
  }
}

// volta pra grade (lista), busca pela placa, exporta pra Excel e le o
// resultado direto do arquivo baixado - colunas pedidas pelo usuario:
// B = placa do veiculo, G = consultas feitas, H = situacao cadastral,
// L = observacao. Le por coluna (nao por nome de cabecalho), igual foi
// pedido, e acha a linha certa procurando a placa na coluna B.
async function buscarResultadoNaGrade(page, placa, log, esperaMs) {
  log(`Aguardando ${Math.round(esperaMs / 1000)}s antes de conferir o resultado na grade...`);
  await page.waitForTimeout(esperaMs);

  // so leitura - pode repetir a vontade se a rede cair (a consulta ja foi salva)
  const arquivo = await comRetry(async () => {
    log('Voltando pra grade de situações cadastrais...');
    await abrirPagina(page, GRID_URL);
    await page.waitForTimeout(1000);

    log(`Buscando "${placa}" na grade...`);
    const busca = page.locator('input[aria-label="Pesquisar na grade de dados"]').first();
    await busca.waitFor({ state: 'visible', timeout: 30000 });
    await busca.click();
    await busca.fill(placa);
    await page.waitForTimeout(2000); // grade filtra sozinha, sem precisar de Enter

    fs.mkdirSync(EXPORT_DIR, { recursive: true });
    log('Exportando planilha da grade filtrada...');
    const exportBtn = page.locator('[aria-label="Exportar todos os dados"]').first();
    await exportBtn.waitFor({ state: 'visible', timeout: 15000 });
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      exportBtn.click(),
    ]);
    const destino = path.join(EXPORT_DIR, `${placa}_${Date.now()}.xlsx`);
    await download.saveAs(destino);
    return destino;
  }, { log, rotulo: 'Ler resultado na grade' });
  log(`Planilha salva em ${arquivo} - lendo colunas B/G/H/L...`);

  const workbook = XLSX.readFile(arquivo);
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const linhas = XLSX.utils.sheet_to_json(sheet, { header: 1 });

  // acha a linha cuja coluna B (indice 1) bate com a placa - nao assume
  // uma posicao fixa de linha, porque nao sabemos quantas linhas de
  // titulo/cabecalho o export inclui antes dos dados
  const linhaEncontrada = linhas.find((linha) => String(linha[1] || '').trim().toUpperCase() === placa.toUpperCase());

  if (!linhaEncontrada) {
    log(`Não encontrei a placa ${placa} na planilha exportada (coluna B).`);
    return { arquivo, placaColB: null, consultas: null, situacaoCadastral: null, observacao: null };
  }

  const resultado = {
    arquivo,
    placaColB: linhaEncontrada[1] ?? null,
    consultas: linhaEncontrada[6] ?? null, // coluna G
    situacaoCadastral: linhaEncontrada[7] ?? null, // coluna H
    observacao: linhaEncontrada[11] ?? null, // coluna L
  };
  log(`Situação cadastral: ${resultado.situacaoCadastral || '(vazio)'} | Observação: ${resultado.observacao || '(vazio)'}`);
  return resultado;
}

/**
 * Processa UMA placa numa aba propria: abre a consulta do zero (/adicionar
 * direto), preenche o veiculo (placa), fornecedor e tipo, salva, confirma,
 * espera, e busca o resultado na grade. Cada aba e independente - so a
 * placa muda entre elas.
 */
async function processarUmaPlaca(page, placaBruta, esperaStatusMs, log) {
  const placa = limparPlaca(placaBruta);
  if (!placa) return { ok: false, error: 'Placa vazia' };

  log('Abrindo formulário de adicionar consulta de veículo...');
  await abrirPaginaComRetry(page, ADICIONAR_URL, log);
  await page.waitForTimeout(1500);

  const encontrouVeiculo = await selecionarVeiculoPorPlaca(page, placa, log);
  if (!encontrouVeiculo) {
    const cancelarBtn = page.locator('[role="button"]:has-text("Cancelar"), button:has-text("Cancelar")').first();
    if (await cancelarBtn.count() > 0) await cancelarBtn.click().catch(() => {});
    else await page.keyboard.press('Escape').catch(() => {});

    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const shot = path.join(DEBUG_DIR, `verificacao_veiculo_nao_encontrado_${placa}_${Date.now()}.png`);
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    return { ok: true, status: 'nao_encontrado', mensagem: `Placa ${placa} não encontrada no Ravex.`, print: shot };
  }

  // fornecedor e tipo: mesmos ids da pagina de pessoa, confirmados pelo
  // usuario direto na tela real desta pagina tambem
  await selecionarComBusca(page, '_fornecedorConsultaPessoaId', FORNECEDOR_PADRAO, log, `fornecedor da consulta (${FORNECEDOR_PADRAO})`, 8000);
  await selecionarPrimeiraOpcao(page, '_consultaCadastralTipoId', log, 'Tipo da consulta', 3000, 0);

  log('Clicando em "Salvar"...');
  const salvarBtn = page.locator('[role="button"]:has-text("Salvar"), button:has-text("Salvar")').first();
  await salvarBtn.waitFor({ state: 'visible', timeout: 15000 });
  await salvarBtn.click();
  await page.waitForTimeout(1000);

  log('Verificando caixa de confirmação...');
  const simBtn = page.locator('[aria-label="Sim"]').first();
  try {
    await simBtn.waitFor({ state: 'visible', timeout: 6000 });
    log('Caixa de confirmação apareceu - clicando em "Sim"...');
    await simBtn.click();
    await page.waitForTimeout(1000);
  } catch {
    log('Nenhuma caixa de confirmação apareceu.');
  }

  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  const shot = path.join(DEBUG_DIR, `verificacao_veiculo_${placa}_${Date.now()}.png`);
  await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
  log(`Consulta cadastral enviada para placa ${placa}. Print salvo em ${shot}.`);

  const resultadoGrade = await buscarResultadoNaGrade(page, placa, log, esperaStatusMs);

  return {
    ok: true,
    status: 'consulta_criada',
    mensagem: `Consulta cadastral enviada para placa ${placa}.`,
    print: shot,
    situacaoCadastral: resultadoGrade.situacaoCadastral,
    consultas: resultadoGrade.consultas,
    observacao: resultadoGrade.observacao,
    planilha: resultadoGrade.arquivo,
  };
}

/**
 * Verifica uma lista de placas no Ravex. Login UMA VEZ, depois uma aba por
 * placa, SEQUENCIAL (fecha antes de abrir a proxima) - mesmo motivo do
 * Trafegus: abrir varias abas em paralelo com o mesmo login ja disparou
 * bloqueio do Cloudflare.
 */
async function executarVerificacao({ placas, esperaStatusMs = ESPERA_STATUS_PADRAO_MS, headless = false }, onProgress) {
  const log = (msg) => {
    console.log(`[veiculo-verificacao] ${msg}`);
    if (onProgress) onProgress(msg);
  };

  const lista = [...new Set((placas || []).map(limparPlaca).filter(Boolean))];
  const resultado = {};

  const { username, password } = getRavexCredentials();
  if (!username || !password) {
    return { ok: false, error: 'Credenciais do Ravex não configuradas. Preencha em Configurações.' };
  }
  if (lista.length === 0) return { ok: false, error: 'Informe ao menos uma placa' };

  const browser = await abrirNavegador({ headless: Boolean(headless) });
  const context = await novoContexto(browser);
  const loginPage = await context.newPage();

  try {
    log('Fazendo login no Ravex...');
    await abrirPaginaComRetry(loginPage, LOGIN_URL, log);
    await loginPage.fill(LOGIN_SELECTOR, username);
    await loginPage.fill(PASSWORD_SELECTOR, password);
    const loginButton = loginPage.locator(
      'button[type="submit"], button:has-text("Entrar"), button:has-text("Login"), button:has-text("Acessar")'
    ).first();
    if (await loginButton.count() > 0) await loginButton.click();
    else await loginPage.locator(PASSWORD_SELECTOR).press('Enter');
    await loginPage.waitForLoadState('networkidle', { timeout: 60000 });
    await loginPage.close();

    log(`Login feito - processando ${lista.length} placa(s) uma por vez...`);

    for (const [indice, placa] of lista.entries()) {
      await pausaEntreConsultas(indice, log);
      const page = await context.newPage();
      try {
        resultado[placa] = await processarUmaPlaca(page, placa, esperaStatusMs, log);
      } catch (err) {
        log(`${placa}: erro - ${err.message}`);
        fs.mkdirSync(DEBUG_DIR, { recursive: true });
        const shot = path.join(DEBUG_DIR, `falha_verificacao_veiculo_${placa}_${Date.now()}.png`);
        await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
        resultado[placa] = { ok: false, status: 'erro', mensagem: `${err.message} — print salvo em ${shot}` };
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

function iniciarVerificacao({ placas, esperaStatusMs, headless }) {
  if (state.running) return { ok: false, error: 'Já existe uma verificação em andamento' };

  const lista = Array.isArray(placas) ? placas : [placas];

  state.running = true;
  state.itens = lista;
  state.log = [];
  state.lastResult = null;

  executarVerificacao({ placas: lista, esperaStatusMs, headless }, pushLog)
    .then((result) => {
      state.lastResult = result;
      activityLog.add({
        tipo: 'status-diario',
        titulo: result.ok ? 'Verificação de veículo concluída' : 'Falha na verificação de veículo',
        detalhe: result.ok
          ? Object.entries(result.resultado || {}).map(([p, r]) => `${p}: ${r.situacaoCadastral || r.status}`).join('; ')
          : result.error,
        ok: result.ok,
      });
    })
    .catch((err) => {
      state.lastResult = { ok: false, error: err.message };
      activityLog.add({ tipo: 'status-diario', titulo: 'Falha na verificação de veículo', detalhe: err.message, ok: false });
    })
    .finally(() => {
      state.running = false;
    });

  return { ok: true, started: true };
}

function getStatus() {
  return { ...state };
}

// planilha simples do ultimo relatorio (o mesmo que aparece na tela) - pra
// baixar e guardar/mandar por e-mail, igual o resto do painel ja faz
function gerarPlanilhaUltimoResultado() {
  const resultado = state.lastResult && state.lastResult.resultado;
  if (!resultado || Object.keys(resultado).length === 0) return null;

  const linhas = [['Placa', 'Status', 'Situação Cadastral', 'Consultas', 'Observação', 'Mensagem']];
  Object.entries(resultado).forEach(([placa, r]) => {
    linhas.push([placa, r.status || '', r.situacaoCadastral || '', r.consultas || '', r.observacao || '', r.mensagem || '']);
  });

  const sheet = XLSX.utils.aoa_to_sheet(linhas);
  sheet['!cols'] = [{ wch: 16 }, { wch: 16 }, { wch: 20 }, { wch: 22 }, { wch: 40 }, { wch: 50 }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Verificação Veículo');

  fs.mkdirSync(EXPORT_DIR, { recursive: true });
  const arquivo = path.join(EXPORT_DIR, `relatorio_verificacao_veiculo_${Date.now()}.xlsx`);
  XLSX.writeFile(workbook, arquivo);
  return arquivo;
}

module.exports = { iniciarVerificacao, getStatus, gerarPlanilhaUltimoResultado };
