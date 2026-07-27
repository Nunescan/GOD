const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { getRavexCredentials } = require('./settings');
const activityLog = require('./activityLog');

// ATENCAO: esta automacao escreve de verdade no Ravex (aloca um cavalo,
// carreta e motorista numa SPE de producao). Diferente do resto do painel
// (que so LE dados), aqui e uma ACAO COM CONSEQUENCIA REAL - por isso ela
// roda com o navegador VISIVEL de proposito (headless:false), pra voce
// acompanhar e poder cancelar (Ctrl+C no terminal do servidor, ou so fechar
// a janela do Chromium) se alguma coisa parecer errada.
//
// O arrasto do card NUNCA usa coordenada de tela fixa como origem - ele
// localiza o card certo pelo codigo da SPE (texto "# <spe>" dentro de
// <ravex-kanban-card>, a mesma estrutura que foi conferida com o usuario) e
// arrasta a partir do centro desse elemento. So o destino do arrasto (a
// coluna onde o card deve cair) ainda e uma coordenada de tela fixa, porque
// nao temos um seletor estavel pra essa coluna - se essa posicao mudar
// (zoom, resolucao, layout), o arrasto pode nao cair no lugar certo. Se o
// card da SPE buscada nao for encontrado, a automacao para e nao arrasta
// nada (nunca arrasta "o que estiver naquela posicao").
const DESTINO_ARRASTO = { x: 1706, y: 290 };

const LOGIN_URL = process.env.RAVEX_URL || 'https://longopercurso.sistema.ravex.com.br/login';
const ALOCACAO_URL = 'https://longopercurso.sistema.ravex.com.br/programacao-transporte';
const LOGIN_SELECTOR = 'input[formcontrolname="username"]';
const PASSWORD_SELECTOR = 'input[formcontrolname="password"]';
const DEBUG_DIR = path.resolve(__dirname, '../../data/downloads/debug');

// estado da automacao em memoria (igual ao padrao do resto do painel -
// cteRunner, cabotagemDaily) - roda em segundo plano, o front acompanha via
// getStatus() enquanto o navegador faz o trabalho (pode levar um tempo)
const state = {
  running: false,
  spe: null,
  log: [],
  lastResult: null,
};

function pushLog(state_, message) {
  state_.log.push({ time: new Date().toISOString(), message });
  if (state_.log.length > 200) state_.log.shift();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function hojeFormatado() {
  const hoje = new Date();
  return `${pad2(hoje.getDate())}/${pad2(hoje.getMonth() + 1)}/${hoje.getFullYear()}`;
}

// localiza o card certo (pelo codigo da SPE) e arrasta ele ate o destino -
// nunca arrasta as cegas: se o card nao aparecer, lanca erro e para tudo
async function arrastarCardDaSpe(page, spe, destino, log) {
  const card = page.locator('ravex-kanban-card').filter({
    has: page.locator('.codigo-programacao', { hasText: `# ${spe}` }),
  }).first();
  await card.waitFor({ state: 'visible', timeout: 30000 });

  const box = await card.boundingBox();
  if (!box) throw new Error(`Encontrei o card da SPE ${spe} mas não consegui medir a posição dele na tela.`);

  const origem = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  log(`Card da SPE ${spe} localizado - arrastando até a coluna de destino...`);

  await page.mouse.move(origem.x, origem.y);
  await page.mouse.down();
  await page.mouse.move(destino.x, destino.y, { steps: 25 });
  await page.waitForTimeout(300);
  await page.mouse.up();
}

async function preencherCombobox(page, seletorFimId, valor, log, rotulo) {
  log(`Preenchendo ${rotulo}...`);
  const input = page.locator(`input[id$="${seletorFimId}"]`).first();
  await input.waitFor({ state: 'visible', timeout: 30000 });
  await input.click();
  await input.fill(String(valor));
  await page.waitForTimeout(400);
  await input.press('Enter');
  await page.waitForTimeout(500);
}

/**
 * Aloca uma SPE no Ravex: busca a programacao, arrasta o card no quadro,
 * preenche veiculo (cavalo/carreta), motorista e as datas de deslocamento
 * (hoje), e clica em "Alocar Composição". Se o Ravex acusar restricao de
 * placa/motorista, devolve esse aviso pro painel mostrar.
 */
async function executarAlocacao({ spe, placaCavalo, placaCarreta, cpfMotorista }, onProgress) {
  const log = (msg) => {
    console.log(`[ravex-alocacao] ${msg}`);
    if (onProgress) onProgress(msg);
  };

  const { username, password } = getRavexCredentials();
  if (!username || !password) {
    return { ok: false, error: 'Credenciais do Ravex não configuradas. Preencha em Configurações.' };
  }
  if (!spe) return { ok: false, error: 'Informe a SPE' };
  if (!placaCavalo || !placaCarreta || !cpfMotorista) {
    return { ok: false, error: 'Informe placa do cavalo, placa da carreta e CPF do motorista' };
  }

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const page = await context.newPage();

  try {
    log('Fazendo login no Ravex...');
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle', timeout: 60000 });
    await page.fill(LOGIN_SELECTOR, username);
    await page.fill(PASSWORD_SELECTOR, password);
    const loginButton = page.locator(
      'button[type="submit"], button:has-text("Entrar"), button:has-text("Login"), button:has-text("Acessar")'
    ).first();
    if (await loginButton.count() > 0) await loginButton.click();
    else await page.locator(PASSWORD_SELECTOR).press('Enter');
    await page.waitForLoadState('networkidle', { timeout: 60000 });

    log('Abrindo Programação de Transporte...');
    await page.goto(ALOCACAO_URL, { waitUntil: 'networkidle', timeout: 60000 });

    log(`Buscando a SPE ${spe}...`);
    const searchInput = page.locator('input[placeholder="Código"]').first();
    await searchInput.waitFor({ state: 'visible', timeout: 30000 });
    await searchInput.click();
    await searchInput.fill(String(spe));
    await searchInput.press('Enter');
    await page.waitForTimeout(2500);

    // ---- arrasto do card no quadro Kanban ----
    // localiza o card pelo codigo da SPE (nunca por coordenada de origem) -
    // se nao achar o card certo, para aqui e nao mexe em nada
    log('Localizando o card dessa SPE no quadro...');
    await arrastarCardDaSpe(page, spe, DESTINO_ARRASTO, log);
    await page.waitForTimeout(1500);

    await preencherCombobox(page, '_veiculo1Id', placaCavalo, log, 'placa do cavalo');
    await preencherCombobox(page, '_veiculo2Id', placaCarreta, log, 'placa da carreta');
    await preencherCombobox(page, '_motoristaId', cpfMotorista, log, 'motorista (CPF)');

    const dataStr = hojeFormatado();
    await preencherCombobox(page, '_previsaoInicioDeslocamento', dataStr, log, 'previsão de início de deslocamento');
    await preencherCombobox(page, '_previsaoFimDeslocamento', dataStr, log, 'previsão de fim de deslocamento');

    log('Clicando em "Alocar Composição"...');
    const alocarBtn = page.locator('dx-button[aria-label="Alocar Composição"]').first();
    await alocarBtn.waitFor({ state: 'visible', timeout: 15000 });
    await alocarBtn.click();
    await page.waitForTimeout(2500);

    // depois de tentar alocar, o Ravex pode mostrar um aviso de restricao
    // (placa ou motorista bloqueado) - captura o texto pra mostrar no painel
    log('Verificando se apareceu algum aviso de restrição...');
    const seletoresAviso = [
      '.dx-toast-message',
      '.dx-overlay-content:has-text("restrição")',
      '[class*="toast"]:has-text("restrição")',
      '.dx-popup-content:has-text("restrição")',
    ];
    let aviso = null;
    for (const seletor of seletoresAviso) {
      const loc = page.locator(seletor).first();
      if (await loc.count() > 0) {
        aviso = (await loc.innerText().catch(() => null)) || aviso;
        if (aviso) break;
      }
    }

    log(aviso ? `Aviso do Ravex: ${aviso}` : 'Concluído sem avisos de restrição.');
    return { ok: true, aviso };
  } catch (err) {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const shot = path.join(DEBUG_DIR, `falha_alocacao_${spe}_${Date.now()}.png`);
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    log(`Erro: ${err.message} (print salvo em ${shot})`);
    return { ok: false, error: `${err.message} — print salvo em ${shot} pra investigar` };
  } finally {
    await browser.close();
  }
}

/**
 * Dispara a alocacao em segundo plano (nao trava a requisicao HTTP - essa
 * automacao pode levar dezenas de segundos por causa do navegador visivel).
 * O front acompanha via getStatus().
 */
function iniciarAlocacao({ spe, placaCavalo, placaCarreta, cpfMotorista }) {
  if (state.running) return { ok: false, error: 'Já existe uma alocação em andamento' };

  state.running = true;
  state.spe = spe;
  state.log = [];
  state.lastResult = null;

  executarAlocacao({ spe, placaCavalo, placaCarreta, cpfMotorista }, (msg) => pushLog(state, msg))
    .then((result) => {
      state.lastResult = result;
      activityLog.add({
        tipo: 'status-diario',
        titulo: result.ok ? `SPE ${spe} alocada no Ravex` : `Falha ao alocar SPE ${spe}`,
        detalhe: result.ok ? (result.aviso || `Cavalo ${placaCavalo} / Carreta ${placaCarreta}`) : result.error,
        ok: result.ok,
      });
    })
    .catch((err) => {
      state.lastResult = { ok: false, error: err.message };
      activityLog.add({ tipo: 'status-diario', titulo: `Falha ao alocar SPE ${spe}`, detalhe: err.message, ok: false });
    })
    .finally(() => {
      state.running = false;
    });

  return { ok: true, started: true };
}

function getStatus() {
  return { ...state };
}

module.exports = { iniciarAlocacao, getStatus };
