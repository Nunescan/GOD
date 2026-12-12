const { fetch: undiciFetch, Agent, ProxyAgent } = require('undici');

// Configuracao de rede unica do projeto: tudo que sai pra internet (o Chromium
// do Playwright e os fetch do Node pra mapa/geocoding/rota) passa por aqui,
// pra proxy corporativo e certificado do antivirus serem resolvidos num lugar so.

// O antivirus/proxy da empresa (ex: Kaspersky) troca o certificado dos sites
// por um proprio, que o Node e o Chromium nao reconhecem. Ligado por padrao
// porque e o ambiente em que o painel roda; fora da rede da empresa (Docker/
// nuvem) deve ficar em "false", pra conferir o certificado de verdade.
function ignorarErrosSsl() {
  return String(process.env.IGNORE_SSL_ERRORS || 'true').trim().toLowerCase() !== 'false';
}

/**
 * Le o proxy do ambiente (PROXY_SERVER, ou os padroes HTTPS_PROXY/HTTP_PROXY).
 * Devolve null se nao tiver proxy, ou { server, username, password, bypass } -
 * exatamente o formato que o Playwright espera.
 */
function getProxyConfig() {
  const env = process.env;
  const bruto = (env.PROXY_SERVER || env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '').trim();
  if (!bruto) return null;

  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(bruto) ? bruto : `http://${bruto}`);
  } catch {
    throw new Error('PROXY_SERVER inválido. Use o formato http://servidor:porta');
  }

  const proxy = { server: `${url.protocol}//${url.host}` };
  const username = env.PROXY_USERNAME || decodeURIComponent(url.username);
  const password = env.PROXY_PASSWORD || decodeURIComponent(url.password);
  if (username) proxy.username = username;
  if (password) proxy.password = password;
  const bypass = (env.PROXY_BYPASS || env.NO_PROXY || env.no_proxy || '').trim();
  if (bypass) proxy.bypass = bypass;
  return proxy;
}

let dispatcher = null;
function getDispatcher() {
  if (dispatcher) return dispatcher;
  const tls = { rejectUnauthorized: !ignorarErrosSsl() };
  const proxy = getProxyConfig();
  if (!proxy) {
    dispatcher = new Agent({ connect: tls });
  } else {
    const opcoes = { uri: proxy.server, requestTls: tls, proxyTls: tls };
    if (proxy.username) {
      opcoes.token = `Basic ${Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64')}`;
    }
    dispatcher = new ProxyAgent(opcoes);
  }
  return dispatcher;
}

// Disjuntor por servidor: firewall que descarta pacote em silencio faz cada
// requisicao esperar o timeout inteiro. Depois de algumas falhas seguidas, para
// de tentar aquele servidor por um tempo e falha na hora - senao 300 buscas de
// geocoding (ou uma tela cheia de tiles) travariam o painel por muitos minutos.
const FALHAS_PRA_ABRIR = 3;
const PAUSA_MS = 60 * 1000;
const hosts = new Map();

function hostIndisponivel(url) {
  const h = hosts.get(new URL(url).host);
  return Boolean(h && h.pausadoAte > Date.now());
}

/**
 * fetch pra servidores externos, ja com proxy, certificado e timeout. Lanca
 * erro se a rede falhar (resposta HTTP de erro nao lanca, igual ao fetch normal).
 */
async function fetchExterno(url, { timeoutMs = 8000, ...opcoes } = {}) {
  const { host } = new URL(url);
  if (hostIndisponivel(url)) throw new Error(`${host} inacessível agora (nova tentativa em instantes)`);
  try {
    const res = await undiciFetch(url, {
      ...opcoes,
      dispatcher: getDispatcher(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    hosts.delete(host);
    return res;
  } catch (err) {
    const h = hosts.get(host) || { falhas: 0, pausadoAte: 0 };
    h.falhas += 1;
    if (h.falhas >= FALHAS_PRA_ABRIR) {
      h.falhas = 0;
      h.pausadoAte = Date.now() + PAUSA_MS;
    }
    hosts.set(host, h);
    const causa = err.cause ? (err.cause.code || err.cause.message) : err.name;
    throw new Error(`${host}: ${err.message}${causa ? ` (${causa})` : ''}`);
  }
}

module.exports = { ignorarErrosSsl, getProxyConfig, fetchExterno, hostIndisponivel };
