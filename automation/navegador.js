const { chromium } = require('playwright');
const { ignorarErrosSsl, getProxyConfig } = require('../server/services/rede');

// Tudo que abre o Chromium no projeto passa por aqui, pra certificado, proxy,
// user agent e retry valerem igual em todas as automacoes.

const USER_AGENT_PADRAO = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const TENTATIVAS = 3;
const INTERVALO_RETRY_MS = 5000;
// pausa entre uma consulta e a proxima (placa, CPF, relatorio), pra nao
// disparar requisicoes em rajada contra o servidor
const PAUSA_ENTRE_CONSULTAS_MS = 2500;

// --ignore-certificate-errors e ignoreHTTPSErrors resolvem o certificado
// trocado pelo antivirus; as outras duas flags foram pedidas junto
const ARGS_SSL = ['--ignore-certificate-errors', '--ignore-ssl-errors', '--disable-web-security'];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abrirNavegador({ headless = true } = {}) {
  return chromium.launch({ headless, args: ignorarErrosSsl() ? ARGS_SSL : [] });
}

/**
 * userAgent: null mantem o do proprio Chromium (usado no Trafegus, onde o
 * Cloudflare ja bloqueou antes - um user agent que nao bate com o navegador
 * real so aumentaria a chance de bloqueio).
 */
function novoContexto(browser, { userAgent, ...opcoes } = {}) {
  const contexto = {
    viewport: { width: 1680, height: 1000 },
    ignoreHTTPSErrors: ignorarErrosSsl(),
    // os seletores dependem dos textos em portugues ("Exportar todos os
    // dados", "Salvar"...) e num servidor na nuvem o idioma padrao e ingles
    locale: 'pt-BR',
    ...opcoes,
  };
  if (userAgent !== null) contexto.userAgent = userAgent || process.env.RAVEX_USER_AGENT || USER_AGENT_PADRAO;
  const proxy = getProxyConfig();
  if (proxy) contexto.proxy = proxy;
  return browser.newContext(contexto);
}

// marca um erro como "vale a pena tentar de novo" / "nao adianta insistir"
function erroDeRede(mensagem) {
  return Object.assign(new Error(mensagem), { tentarDeNovo: true });
}
function erroDefinitivo(mensagem) {
  return Object.assign(new Error(mensagem), { tentarDeNovo: false });
}

function isErroDeRede(err) {
  if (typeof err.tentarDeNovo === 'boolean') return err.tentarDeNovo;
  if (/ERR_CERT_/.test(err.message)) return false; // certificado recusado nao muda em 5 segundos
  return err.name === 'TimeoutError'
    || /net::ERR_|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up/i.test(err.message);
}

function primeiraLinha(err) {
  return String(err.message).split('\n')[0];
}

/**
 * Roda fn e, se falhar por REDE (conexao caiu, timeout, 502/503/504), tenta de
 * novo - ate 3 vezes, com 5s de intervalo. Qualquer outro erro sobe na hora.
 * Use so em passos que podem ser repetidos sem efeito colateral: nunca em volta
 * de um clique em "Salvar"/"Alocar", que criaria o registro duas vezes.
 */
async function comRetry(fn, { log = () => {}, rotulo = 'Operação', tentativas = TENTATIVAS, intervaloMs = INTERVALO_RETRY_MS } = {}) {
  for (let tentativa = 1; ; tentativa += 1) {
    try {
      return await fn(tentativa);
    } catch (err) {
      if (!isErroDeRede(err) || tentativa >= tentativas) throw err;
      log(`${rotulo}: falha de rede (${primeiraLinha(err)}). Tentando de novo em ${intervaloMs / 1000}s (tentativa ${tentativa + 1} de ${tentativas})...`);
      await sleep(intervaloMs);
    }
  }
}

// page.goto nao considera 502/503/504 como erro - aqui vira erro de rede
async function abrirPagina(page, url) {
  const resposta = await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
  if (resposta && [408, 429, 500, 502, 503, 504].includes(resposta.status())) {
    throw erroDeRede(`o servidor respondeu HTTP ${resposta.status()}`);
  }
}

function abrirPaginaComRetry(page, url, log) {
  return comRetry(() => abrirPagina(page, url), { log, rotulo: 'Abrir página' });
}

// pausa antes de cada item, menos do primeiro
async function pausaEntreConsultas(indice, log = () => {}) {
  if (indice === 0) return;
  log(`Aguardando ${PAUSA_ENTRE_CONSULTAS_MS / 1000}s antes da próxima consulta...`);
  await sleep(PAUSA_ENTRE_CONSULTAS_MS);
}

module.exports = {
  abrirNavegador,
  novoContexto,
  comRetry,
  abrirPagina,
  abrirPaginaComRetry,
  pausaEntreConsultas,
  erroDeRede,
  erroDefinitivo,
  primeiraLinha,
};
