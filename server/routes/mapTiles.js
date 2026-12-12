const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fetchExterno } = require('../services/rede');

// Proxy dos "tiles" (as imagens de 256px que formam o fundo do mapa). O
// navegador so fala com este servidor; quem busca la fora e o Node, que sabe
// passar pelo proxy da empresa. Fica atras do requireAuth, entao nao vira um
// proxy aberto quando hospedado na nuvem.

const router = express.Router();

const CACHE_DIR = path.resolve(__dirname, '../../data/cache/tiles');
const MAX_ZOOM = 19;
const DIA_MS = 24 * 60 * 60 * 1000;
const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

// De onde vem o mapa:
//  1. TILE_URL      - qualquer servidor, no formato https://.../{z}/{x}/{y}.png
//  2. CARTO_API_KEY - CARTO Dark Matter (o visual original). Desde o fim de
//                     2026 o CARTO exige chave; sem ela TODO tile vem com
//                     "API KEY REQUIRED" escrito em cima.
//  3. padrao        - OpenStreetMap, sem chave (o front escurece por CSS)
function getFornecedor() {
  if (process.env.TILE_URL) {
    return {
      url: process.env.TILE_URL,
      attribution: process.env.TILE_ATTRIBUTION || OSM_ATTRIBUTION,
      escurecer: process.env.TILE_DARK_FILTER === 'true',
    };
  }
  if (process.env.CARTO_API_KEY) {
    return {
      url: `https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(process.env.CARTO_API_KEY)}`,
      attribution: `${OSM_ATTRIBUTION} &copy; <a href="https://carto.com/attributions">CARTO</a>`,
      escurecer: false,
    };
  }
  return { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: OSM_ATTRIBUTION, escurecer: true };
}

// o OpenStreetMap bloqueia user agent generico e pede um que identifique o
// programa, de preferencia com um contato (opcional, via TILE_CONTACT)
function getUserAgent() {
  const contato = (process.env.TILE_CONTACT || '').trim();
  return `painel-monitoramento/1.0${contato ? ` (${contato})` : ''}`;
}

// o servidor de mapas pode pedir o Referer; manda so a origem, nunca o
// endereco completo (a busca do mapa leva a SPE na URL: mapa.html?q=...)
function origemDoReferer(req) {
  try {
    return `${new URL(req.get('referer')).origin}/`;
  } catch {
    return null;
  }
}

function duracaoDoCache(cacheControl) {
  const m = /max-age=(\d+)/.exec(cacheControl || '');
  return m ? Math.min(parseInt(m[1], 10) * 1000, 30 * DIA_MS) : 7 * DIA_MS;
}

async function baixarTile(url, referer) {
  const headers = { 'User-Agent': getUserAgent(), Accept: 'image/*' };
  if (referer) headers.Referer = referer;
  const res = await fetchExterno(url, { headers });
  const tipo = res.headers.get('content-type') || '';
  if (!res.ok) throw new Error(`servidor de mapas respondeu HTTP ${res.status}`);
  // firewall corporativo costuma devolver a pagina de bloqueio com status 200
  if (!tipo.startsWith('image/')) throw new Error(`veio "${tipo}" no lugar da imagem (provável página de bloqueio do firewall)`);
  if (/^"?wm-/.test(res.headers.get('etag') || '')) throw new Error('CARTO_API_KEY inválida ou sem permissão');
  return { imagem: Buffer.from(await res.arrayBuffer()), validoPorMs: duracaoDoCache(res.headers.get('cache-control')) };
}

// grava em arquivo temporario e renomeia, pra nunca servir imagem pela metade.
// A data de modificacao do arquivo guarda ATE QUANDO ele vale.
async function salvarNoCache(arquivo, imagem, validoPorMs) {
  await fs.promises.mkdir(path.dirname(arquivo), { recursive: true });
  const tmp = `${arquivo}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(tmp, imagem);
  await fs.promises.utimes(tmp, new Date(), new Date(Date.now() + validoPorMs));
  await fs.promises.rename(tmp, arquivo);
}

async function lerDoCache(arquivo) {
  try {
    const [imagem, info] = await Promise.all([fs.promises.readFile(arquivo), fs.promises.stat(arquivo)]);
    return { imagem, restanteMs: info.mtimeMs - Date.now() };
  } catch {
    return null;
  }
}

function enviar(res, imagem, validoPorMs) {
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', `private, max-age=${Math.max(0, Math.round(validoPorMs / 1000))}`);
  res.send(imagem);
}

let ultimoErroLogado = 0;
function logarErro(err) {
  if (Date.now() - ultimoErroLogado < 30000) return; // um mapa inteiro falhando sao dezenas de tiles
  ultimoErroLogado = Date.now();
  console.error(`[mapa] não consegui baixar o fundo do mapa: ${err.message}`);
}

router.get('/info', (req, res) => {
  const { attribution, escurecer } = getFornecedor();
  res.json({ attribution, escurecer, maxZoom: MAX_ZOOM });
});

router.get('/:z(\\d+)/:x(\\d+)/:y(\\d+):escala(@2x)?.png', async (req, res) => {
  const z = Number(req.params.z);
  const x = Number(req.params.x);
  const y = Number(req.params.y);
  if (z > MAX_ZOOM || x >= 2 ** z || y >= 2 ** z) return res.status(400).json({ ok: false, error: 'Tile inválido' });

  const { url: modelo } = getFornecedor();
  const escala = modelo.includes('{r}') ? (req.params.escala || '') : '';
  const url = modelo
    .replace('{z}', z).replace('{x}', x).replace('{y}', y).replace('{r}', escala)
    .replace('{s}', 'abc'[(x + y) % 3]);

  const pastaFornecedor = crypto.createHash('sha1').update(modelo).digest('hex').slice(0, 10);
  const arquivo = path.join(CACHE_DIR, pastaFornecedor, String(z), String(x), `${y}${escala}.png`);

  const salvo = await lerDoCache(arquivo);
  if (salvo && salvo.restanteMs > 0) return enviar(res, salvo.imagem, salvo.restanteMs);

  try {
    const { imagem, validoPorMs } = await baixarTile(url, origemDoReferer(req));
    enviar(res, imagem, validoPorMs);
    await salvarNoCache(arquivo, imagem, validoPorMs).catch((err) => console.error('[mapa] erro ao salvar cache:', err.message));
  } catch (err) {
    logarErro(err);
    if (salvo) return enviar(res, salvo.imagem, 5 * 60 * 1000); // vencido, mas melhor que nada
    res.status(502).json({ ok: false, error: `Fundo do mapa indisponível: ${err.message}` });
  }
});

module.exports = router;
