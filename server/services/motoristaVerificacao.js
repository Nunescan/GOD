const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { getRavexCredentials } = require('./settings');
const activityLog = require('./activityLog');
const { abrirNavegador, novoContexto, comRetry, abrirPagina, abrirPaginaComRetry, pausaEntreConsultas } = require('../../automation/navegador');

// ATENCAO: mexe de verdade no Ravex (abre consultas de situacao cadastral
// pra pessoas/motoristas reais). Roda com o navegador VISIVEL de proposito
// (headless:false) pra acompanhar. Testada passo a passo contra o site real.
// Processa uma lista de CPFs SEQUENCIALMENTE (login uma vez, uma aba por
// CPF, fecha antes de abrir a proxima) - abrir varias abas em paralelo com
// o mesmo login ja disparou bloqueio do Cloudflare no Trafegus, entao aqui
// tambem fica sequencial por seguranca.

const LOGIN_URL = process.env.RAVEX_URL || 'https://longopercurso.sistema.ravex.com.br/login';
const CONSULTA_URL = 'https://longopercurso.sistema.ravex.com.br/situacao-consulta-cadastral-pessoa';
const LOGIN_SELECTOR = 'input[formcontrolname="username"]';
const PASSWORD_SELECTOR = 'input[formcontrolname="password"]';
const DEBUG_DIR = path.resolve(__dirname, '../../data/downloads/debug');
const EXPORT_DIR = path.resolve(__dirname, '../../data/downloads/ravex-export');
const FORNECEDOR_PADRAO = 'Gateway Trafegus';
// tempo de espera padrao (1min30s) depois de salvar a consulta, antes de
// buscar o resultado na grade - configuravel, igual o Trafegus, porque
// varia de dia pra dia
const ESPERA_STATUS_PADRAO_MS = 90000;

const state = {
  running: false,
  itens: [],
  log: [],
  lastResult: null,
};

function pushLog(message) {
  state.log.push({ time: new Date().toISOString(), message });
  if (state.log.length > 300) state.log.shift();
}

// tira pontos/traco - o proprio usuario foi explicito que o campo quer so
// numero (ex: 30336761899, nao 303.367.618-99)
function limparCpf(cpf) {
  return String(cpf || '').replace(/\D/g, '');
}

// clica na primeira sugestao da lista, restrita ao popup DESSE campo
// especifico (via aria-owns, que o DevExtreme seta no input assim que o
// dropdown abre). ".dx-list-item" sozinho e generico demais - o menu lateral
// do site TAMBEM usa essa classe pros itens dele, entao sem esse escopo o
// codigo as vezes clicava num item do menu por engano (abria/fechava a
// barra lateral em vez de escolher a opcao certa)
// indice: 0 = primeira opcao da lista, 1 = segunda, etc (usado pro campo
// "Tipo" - "Consulta cadastral" e a 1a opcao, "Consulta de restrições" e a 2a)
//
// BUG CORRIGIDO: pro campo de pessoa (busca em ~74 mil registros), a lista
// abre com um resultado PROVISORIO (ou a lista anterior, ainda de pe) antes
// da busca de verdade terminar - o codigo clicava nesse primeiro item cedo
// demais, pegando o item errado (visualmente aparecia certo, sumia rapido e
// trocava pra outro, exatamente como reportado). Correcao: espera o
// indicador de carregamento do DevExtreme (.dx-loadpanel-content, mesmo
// usado no ravexClient.js pra grade) sumir ANTES de confiar na lista.
async function clicarPrimeiraSugestao(page, input, timeoutMs, indice = 0) {
  await page.waitForTimeout(150); // folga curta pro aria-owns ser setado
  await page.locator('.dx-loadpanel-content').waitFor({ state: 'hidden', timeout: timeoutMs }).catch(() => {});
  const popupId = await input.getAttribute('aria-owns').catch(() => null);
  const lista = popupId
    ? page.locator(`#${popupId} .dx-list-item`)
    : page.locator('.dx-selectbox-popup .dx-list-item, .dx-dropdowneditor-overlay .dx-list-item');
  const item = lista.nth(indice);
  await item.waitFor({ state: 'visible', timeout: timeoutMs });
  // ainda assim, garante que a lista parou de mudar antes de clicar - espera
  // o texto do primeiro item ficar igual em duas leituras seguidas (se
  // ainda estiver trocando de conteudo, espera mais um pouco e le de novo)
  let textoAnterior = null;
  for (let tentativa = 0; tentativa < 6; tentativa += 1) {
    const textoAtual = (await item.textContent().catch(() => null)) || '';
    if (textoAtual && textoAtual === textoAnterior) break;
    textoAnterior = textoAtual;
    await page.waitForTimeout(250);
  }
  await item.click();
}

// digita um valor de busca e CLICA na primeira sugestao que aparecer - o
// Enter puro as vezes nao confirma a selecao de verdade (fica so "digitado"),
// deixando os campos dependentes seguintes desabilitados. mesmo problema e
// mesma solucao ja confirmados no Trafegus (select2), aqui e DevExtreme mas
// o principio e o mesmo. timeoutMs configuravel: o campo de pessoa busca em
// ~74 mil registros (precisa de mais tempo); fornecedor/tipo sao listas
// pequenas e fixas, ja carregadas - nao precisam de espera longa.
async function selecionarComBusca(page, seletorFimId, valor, log, rotulo, timeoutMs = 20000) {
  log(`Preenchendo ${rotulo}...`);
  const input = page.locator(`input[id$="${seletorFimId}"]`).first();
  await input.waitFor({ state: 'visible', timeout: 30000 });
  await input.click();
  await input.fill(String(valor));
  try {
    await clicarPrimeiraSugestao(page, input, timeoutMs);
  } catch {
    // nenhuma sugestao apareceu a tempo - Enter como ultimo recurso
    await input.press('Enter');
  }
  await page.waitForTimeout(300);
}

// campo tipo "Tipo" - poucas opcoes fixas, sem precisar digitar nada pra
// buscar, e ja carregadas (rapido) - so abre e clica na opcao pedida
// (indice 0 = "Consulta cadastral", 1 = "Consulta de restrições")
async function selecionarPrimeiraOpcao(page, seletorFimId, log, rotulo, timeoutMs = 3000, indice = 0) {
  log(`Selecionando ${rotulo}...`);
  const input = page.locator(`input[id$="${seletorFimId}"]`).first();
  await input.waitFor({ state: 'visible', timeout: 30000 });
  await input.click();
  try {
    await clicarPrimeiraSugestao(page, input, timeoutMs, indice);
  } catch {
    // lista nao abriu a tempo - seta pra baixo (indice+1 vezes) + Enter
    // como ultimo recurso
    for (let i = 0; i <= indice; i++) {
      await input.press('ArrowDown');
      await page.waitForTimeout(200);
    }
    await input.press('Enter');
  }
  await page.waitForTimeout(300);
}

// campo "Nome da pessoa" - se o CPF nao bater com ninguem, nenhuma sugestao
// aparece e os campos seguintes (fornecedor, tipo) ficam travados
// (disabled) pra sempre. detecta isso explicitamente e devolve false, pra
// quem chama parar ali em vez de tentar mexer em campo desabilitado.
async function selecionarPessoaPorCpf(page, cpf, log) {
  log(`Preenchendo CPF do motorista (${cpf})...`);
  const input = page.locator('input[id$="_pessoaId"]').first();
  await input.waitFor({ state: 'visible', timeout: 30000 });
  await input.click();
  await input.fill(String(cpf));
  try {
    await clicarPrimeiraSugestao(page, input, 20000);
    return true;
  } catch {
    log(`CPF ${cpf} não encontrou nenhuma pessoa correspondente no Ravex.`);
    return false;
  }
}

// volta pra grade (lista), busca pelo CPF, exporta pra Excel e le o
// resultado direto do arquivo baixado. diferente da grade de veiculo, aqui
// o CPF nao fica numa coluna fixa conhecida (a coluna B e "Nome da
// pessoa") - entao acha a linha certa procurando o CPF em QUALQUER coluna
// da linha, em vez de uma coluna especifica.
async function buscarResultadoNaGrade(page, cpf, log, esperaMs) {
  log(`Aguardando ${Math.round(esperaMs / 1000)}s antes de conferir o resultado na grade...`);
  await page.waitForTimeout(esperaMs);

  // so leitura - pode repetir a vontade se a rede cair (a consulta ja foi salva)
  const arquivo = await comRetry(async () => {
    log('Voltando pra grade de situações cadastrais...');
    await abrirPagina(page, CONSULTA_URL);
    await page.waitForTimeout(1000);

    log(`Buscando "${cpf}" na grade...`);
    const busca = page.locator('input[aria-label="Pesquisar na grade de dados"]').first();
    await busca.waitFor({ state: 'visible', timeout: 30000 });
    await busca.click();
    await busca.fill(cpf);
    await page.waitForTimeout(2000); // grade filtra sozinha, sem precisar de Enter

    fs.mkdirSync(EXPORT_DIR, { recursive: true });
    log('Exportando planilha da grade filtrada...');
    const exportBtn = page.locator('[aria-label="Exportar todos os dados"]').first();
    await exportBtn.waitFor({ state: 'visible', timeout: 15000 });
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      exportBtn.click(),
    ]);
    const destino = path.join(EXPORT_DIR, `${cpf}_${Date.now()}.xlsx`);
    await download.saveAs(destino);
    return destino;
  }, { log, rotulo: 'Ler resultado na grade' });
  log(`Planilha salva em ${arquivo} - lendo colunas G/H/L...`);

  const workbook = XLSX.readFile(arquivo);
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const linhas = XLSX.utils.sheet_to_json(sheet, { header: 1 });

  const linhaEncontrada = linhas.find((linha) => linha.some((cel) => String(cel || '').replace(/\D/g, '') === cpf));

  if (!linhaEncontrada) {
    log(`Não encontrei o CPF ${cpf} na planilha exportada.`);
    return { arquivo, consultas: null, situacaoCadastral: null, observacao: null };
  }

  const resultado = {
    arquivo,
    consultas: linhaEncontrada[6] ?? null, // coluna G
    situacaoCadastral: linhaEncontrada[7] ?? null, // coluna H
    observacao: linhaEncontrada[11] ?? null, // coluna L
  };
  log(`Situação cadastral: ${resultado.situacaoCadastral || '(vazio)'} | Observação: ${resultado.observacao || '(vazio)'}`);
  return resultado;
}

// indice da opcao no campo "Tipo" - confirmado pelo usuario direto na tela real
const TIPO_CONSULTA_INDICE = {
  cadastral: 0,     // "Consulta cadastral"
  restricoes: 1,    // "Consulta de restrições"
};

/**
 * Processa UM cpf numa aba propria: abre a consulta do zero, preenche a
 * pessoa (CPF), o fornecedor e o tipo, salva, confirma, espera, e busca o
 * resultado na grade. Cada aba e independente - so o cpf muda entre elas.
 */
async function processarUmCpf(page, cpfBruto, tipoConsulta, esperaStatusMs, log) {
  const cpf = limparCpf(cpfBruto);
  if (!cpf) return { ok: false, error: 'CPF vazio' };

  log(`Abrindo consulta de situação cadastral...`);
  await abrirPaginaComRetry(page, CONSULTA_URL, log);
  await page.waitForTimeout(1500);

  log('Clicando em "Adicionar"...');
  const addBtn = page.locator('dx-button[ravexdxbuttonrouterlink="adicionar"]').first();
  await addBtn.waitFor({ state: 'visible', timeout: 30000 });
  await addBtn.click();
  await page.waitForTimeout(1500);

  const encontrouPessoa = await selecionarPessoaPorCpf(page, cpf, log);
  if (!encontrouPessoa) {
    const cancelarBtn = page.locator('[role="button"]:has-text("Cancelar"), button:has-text("Cancelar")').first();
    if (await cancelarBtn.count() > 0) await cancelarBtn.click().catch(() => {});
    else await page.keyboard.press('Escape').catch(() => {});

    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const shot = path.join(DEBUG_DIR, `verificacao_motorista_nao_encontrado_${cpf}_${Date.now()}.png`);
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    return { ok: true, status: 'nao_encontrado', mensagem: `CPF ${cpf} não encontrado no Ravex.`, print: shot };
  }

  const indiceTipo = TIPO_CONSULTA_INDICE[tipoConsulta] ?? TIPO_CONSULTA_INDICE.cadastral;
  await selecionarComBusca(page, '_fornecedorConsultaPessoaId', FORNECEDOR_PADRAO, log, `fornecedor da consulta (${FORNECEDOR_PADRAO})`, 3000);
  await selecionarPrimeiraOpcao(page, '_consultaCadastralTipoId', log, `Tipo da consulta (${tipoConsulta})`, 3000, indiceTipo);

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
  const shot = path.join(DEBUG_DIR, `verificacao_motorista_${cpf}_${Date.now()}.png`);
  await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
  log(`Consulta cadastral enviada para CPF ${cpf}. Print salvo em ${shot}.`);

  const resultadoGrade = await buscarResultadoNaGrade(page, cpf, log, esperaStatusMs);

  return {
    ok: true,
    status: 'consulta_criada',
    mensagem: `Consulta cadastral enviada para CPF ${cpf}.`,
    print: shot,
    situacaoCadastral: resultadoGrade.situacaoCadastral,
    consultas: resultadoGrade.consultas,
    observacao: resultadoGrade.observacao,
    planilha: resultadoGrade.arquivo,
  };
}

const NOME_TIPO_CONSULTA = {
  cadastral: 'Consulta cadastral',
  restricoes: 'Consulta de restrições',
};

/**
 * Verifica uma lista de CPFs no Ravex, pros tipos de consulta pedidos
 * (cadastral e/ou restricoes - por padrao os dois). Login UMA VEZ, depois
 * uma aba por CPF+tipo, SEQUENCIAL (fecha antes de abrir a proxima).
 */
async function executarVerificacao({ cpfs, tiposConsulta = ['cadastral', 'restricoes'], esperaStatusMs = ESPERA_STATUS_PADRAO_MS, headless = false }, onProgress) {
  const log = (msg) => {
    console.log(`[motorista-verificacao] ${msg}`);
    if (onProgress) onProgress(msg);
  };

  const lista = [...new Set((cpfs || []).map(limparCpf).filter(Boolean))];
  const resultado = {};

  const { username, password } = getRavexCredentials();
  if (!username || !password) {
    return { ok: false, error: 'Credenciais do Ravex não configuradas. Preencha em Configurações.' };
  }
  if (lista.length === 0) return { ok: false, error: 'Informe ao menos um CPF' };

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

    const tipos = tiposConsulta.length > 0 ? tiposConsulta : ['cadastral'];
    log(`Login feito - processando ${lista.length} CPF(s) × ${tipos.length} tipo(s) de consulta, um por vez...`);

    let indice = 0;
    for (const cpf of lista) {
      for (const tipoConsulta of tipos) {
        await pausaEntreConsultas(indice, log);
        indice += 1;
        // chave inclui o tipo quando ha mais de um, pra nao um resultado
        // sobrescrever o outro (ex: mesmo CPF, cadastral E restricoes)
        const chave = tipos.length > 1 ? `${cpf} (${NOME_TIPO_CONSULTA[tipoConsulta] || tipoConsulta})` : cpf;
        const page = await context.newPage();
        try {
          resultado[chave] = await processarUmCpf(page, cpf, tipoConsulta, esperaStatusMs, log);
        } catch (err) {
          log(`${chave}: erro - ${err.message}`);
          fs.mkdirSync(DEBUG_DIR, { recursive: true });
          const shot = path.join(DEBUG_DIR, `falha_verificacao_motorista_${cpf}_${Date.now()}.png`);
          await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
          resultado[chave] = { ok: false, status: 'erro', mensagem: `${err.message} — print salvo em ${shot}` };
        } finally {
          await page.close().catch(() => {});
        }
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

function iniciarVerificacao({ cpfs, tiposConsulta = ['cadastral', 'restricoes'], esperaStatusMs, headless }) {
  if (state.running) return { ok: false, error: 'Já existe uma verificação em andamento' };

  const lista = Array.isArray(cpfs) ? cpfs : [cpfs];

  state.running = true;
  state.itens = lista;
  state.log = [];
  state.lastResult = null;

  executarVerificacao({ cpfs: lista, tiposConsulta, esperaStatusMs, headless }, pushLog)
    .then((result) => {
      state.lastResult = result;
      activityLog.add({
        tipo: 'status-diario',
        titulo: result.ok ? 'Verificação de motorista concluída' : 'Falha na verificação de motorista',
        detalhe: result.ok
          ? Object.entries(result.resultado || {}).map(([c, r]) => `${c}: ${r.situacaoCadastral || r.status}`).join('; ')
          : result.error,
        ok: result.ok,
      });
    })
    .catch((err) => {
      state.lastResult = { ok: false, error: err.message };
      activityLog.add({ tipo: 'status-diario', titulo: 'Falha na verificação de motorista', detalhe: err.message, ok: false });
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

  const linhas = [['CPF/Consulta', 'Status', 'Situação Cadastral', 'Consultas', 'Observação', 'Mensagem']];
  Object.entries(resultado).forEach(([chave, r]) => {
    linhas.push([chave, r.status || '', r.situacaoCadastral || '', r.consultas || '', r.observacao || '', r.mensagem || '']);
  });

  const sheet = XLSX.utils.aoa_to_sheet(linhas);
  sheet['!cols'] = [{ wch: 32 }, { wch: 16 }, { wch: 20 }, { wch: 22 }, { wch: 40 }, { wch: 50 }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Verificação Motorista');

  fs.mkdirSync(EXPORT_DIR, { recursive: true });
  const arquivo = path.join(EXPORT_DIR, `relatorio_verificacao_motorista_${Date.now()}.xlsx`);
  XLSX.writeFile(workbook, arquivo);
  return arquivo;
}

module.exports = { iniciarVerificacao, getStatus, gerarPlanilhaUltimoResultado };
