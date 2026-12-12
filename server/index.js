require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const { loginAndExport } = require('../automation/ravexClient');
const { rebuildCache, readCache } = require('./services/pipeline');
const { estimateRemaining } = require('./services/route');
const { requireAuth } = require('./middleware/auth');
const launcherRoutes = require('./routes/launcher');
const authRoutes = require('./routes/auth');
const settingsRoutes = require('./routes/settings');
const cabotagemRoutes = require('./routes/cabotagem');
const notasRoutes = require('./routes/notas');
const statusDiarioRoutes = require('./routes/statusDiario');
const logRoutes = require('./routes/log');
const configRoutes = require('./routes/config');
const mapTilesRoutes = require('./routes/mapTiles');
const activityLog = require('./services/activityLog');
const agendadorRavex = require('./services/agendadorRavex');
const settings = require('./services/settings');
const cabotagemDaily = require('./services/cabotagemDaily');
const statusDiario = require('./services/statusDiario');

const app = express();
const PORT = parseInt(process.env.PORT || '4173', 10);
// por padrao escuta so em localhost: este servidor guarda dados internos da
// empresa e nao deve ficar acessivel por outros dispositivos na mesma rede. So
// o Docker/nuvem muda isso (HOST=0.0.0.0), e ai APP_PASSWORD e obrigatoria.
const HOST = process.env.HOST || '127.0.0.1';

// rede de seguranca: um erro nao tratado em qualquer lugar (ex: uma rota que
// esqueceu um try/catch, uma promise rejeitada sem .catch) nao pode derrubar
// o servidor inteiro - so loga e continua rodando. Cada rota deve tratar seus
// proprios erros; isso aqui e so o ultimo recurso.
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException] o servidor continua rodando, mas isso e um bug pra investigar:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection] o servidor continua rodando, mas isso e um bug pra investigar:', err);
});

// na nuvem quem recebe o HTTPS e o proxy da plataforma; sem isto o Express acha
// que toda conexao e HTTP e que todo mundo tem o mesmo IP
if (settings.estaExposto()) app.set('trust proxy', 1);

app.use(cors());
app.use(express.json());

// ---------- estado da automacao (em memoria) ----------
const automationState = {
  running: false,
  log: [],
  lastResult: null,
};

function pushLog(message) {
  automationState.log.push({ time: new Date().toISOString(), message });
  if (automationState.log.length > 200) automationState.log.shift();
}

async function runAutomationAndRefresh(opts = {}) {
  if (automationState.running) return { ok: false, error: 'Automacao ja esta em andamento' };
  automationState.running = true;
  automationState.log = [];
  try {
    pushLog(opts.visible ? 'Iniciando automacao (modo visivel)...' : 'Iniciando automacao (login + exportacao)...');
    const result = await loginAndExport((msg) => pushLog(msg), { headless: !opts.visible });
    automationState.lastResult = result;
    if (result.ok) {
      pushLog('Processando planilha e atualizando mapa...');
      await rebuildCache();
      pushLog('Concluido.');
    }
    activityLog.add({
      tipo: 'ravex',
      titulo: result.ok ? 'Monitoramento do Ravex atualizado' : 'Falha ao atualizar o Ravex',
      detalhe: result.ok ? 'Planilhas exportadas e processadas com sucesso.' : result.error,
      ok: result.ok,
    });
    return result;
  } catch (err) {
    pushLog(`Erro inesperado: ${err.message}`);
    automationState.lastResult = { ok: false, error: err.message };
    activityLog.add({ tipo: 'ravex', titulo: 'Falha ao atualizar o Ravex', detalhe: err.message, ok: false });
    return automationState.lastResult;
  } finally {
    automationState.running = false;
  }
}

// se o monitoramento estiver desatualizado (ou nunca rodou), atualiza
// sozinho assim que alguem loga no painel - pedido explicito do usuario
// pra nao precisar clicar em "atualizar" toda vez que entra
const MONITORAMENTO_FRESCO_MINUTOS_LOGIN = 10;
function monitoramentoEstaFrescoParaLogin() {
  const cache = readCache();
  if (!cache || !cache.updatedAt) return false;
  const idadeMin = (Date.now() - new Date(cache.updatedAt).getTime()) / 60000;
  return idadeMin < MONITORAMENTO_FRESCO_MINUTOS_LOGIN;
}
function atualizarRavexAoLogar() {
  if (automationState.running || monitoramentoEstaFrescoParaLogin()) return;
  console.log('[login] Monitoramento do Ravex desatualizado - atualizando automaticamente...');
  runAutomationAndRefresh().catch((err) => console.error('[login] erro ao atualizar automaticamente:', err.message));
}

app.use('/api/auth', authRoutes(atualizarRavexAoLogar));
app.use(requireAuth);
app.use(express.static(path.resolve(__dirname, '../public')));

// ---------- rotas ----------
app.post('/api/automation/run', (req, res) => {
  if (automationState.running) {
    return res.status(409).json({ ok: false, error: 'Automacao ja esta em andamento' });
  }
  const visible = Boolean((req.body || {}).visible);
  runAutomationAndRefresh({ visible }); // roda em segundo plano; o front acompanha via /status
  res.json({ ok: true, started: true });
});

app.get('/api/automation/status', (req, res) => {
  res.json(automationState);
});

app.get('/api/data', (req, res) => {
  const cache = readCache();
  res.json(cache || { updatedAt: null, total: 0, rows: [] });
});

app.get('/api/data/search', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const cache = readCache();
  if (!cache) return res.json({ updatedAt: null, total: 0, rows: [] });
  if (!q) return res.json(cache);

  const rows = cache.rows.filter((r) =>
    [r.programacao, r.origem, r.destino, r.posicaoAtual, r.placa, r.carreta, r.motorista, r.status]
      .some((field) => String(field || '').toLowerCase().includes(q))
  );
  res.json({ updatedAt: cache.updatedAt, total: rows.length, rows });
});

app.get('/api/map', (req, res) => {
  const cache = readCache();
  if (!cache) return res.json({ updatedAt: null, total: 0, points: [] });

  const points = cache.rows
    .filter((r) => r.posicaoAtualGeo)
    .map((r) => ({
      programacao: r.programacao,
      placa: r.placa,
      carreta: r.carreta,
      motorista: r.motorista,
      status: r.status,
      origem: r.origem,
      destino: r.destino,
      posicaoAtual: r.posicaoAtual,
      lat: r.posicaoAtualGeo.lat,
      lng: r.posicaoAtualGeo.lng,
      posicaoPrecisa: r.posicaoAtualGeo.source === 'veiculo',
      origemGeo: r.origemGeo,
      destinoGeo: r.destinoGeo,
      transportadora: r.transportadora,
      previsaoChegada: r.previsaoChegada,
      dataSaida: r.dataSaida,
      raw: r.raw,
    }));

  res.json({ updatedAt: cache.updatedAt, total: points.length, points });
});

// Detalhe de uma carga especifica: origem, destino e quanto falta pra chegar
// (usado quando o usuario busca por uma Programacao de Transporte).
app.get('/api/route', async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (!q) return res.status(400).json({ ok: false, error: 'informe ?q=<programacao>' });

  const cache = readCache();
  if (!cache) return res.status(404).json({ ok: false, error: 'Nenhuma planilha carregada ainda' });

  const row = cache.rows.find((r) => r.programacao.toLowerCase() === q)
    || cache.rows.find((r) => r.programacao.toLowerCase().includes(q));

  if (!row) return res.status(404).json({ ok: false, error: 'Programacao nao encontrada' });

  const remaining = await estimateRemaining(row.posicaoAtualGeo, row.destinoGeo);
  res.json({ ok: true, row, remaining });
});

app.post('/api/data/reprocess', async (req, res) => {
  try {
    const cache = await rebuildCache();
    res.json({ ok: true, updatedAt: cache.updatedAt, total: cache.total });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use('/api/launcher', launcherRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/config', configRoutes);
app.use('/api/map-tiles', mapTilesRoutes);
app.use('/api/cabotagem', cabotagemRoutes);
app.use('/api/notas', notasRoutes);
app.use('/api/status-diario', statusDiarioRoutes);
app.use('/api/log', logRoutes);

app.listen(PORT, HOST, () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);

  if (settings.estaExposto() && !settings.isAppPasswordConfigured()) {
    console.warn('[seguranca] APP_PASSWORD não definida: ninguém consegue entrar no painel até você definir.');
  }

  // horario fixo e/ou intervalo, conforme a tela de Configuracoes
  agendadorRavex.iniciar((motivo) => {
    if (automationState.running) return false;
    console.log(`[agendador] Atualizando o Ravex automaticamente (${motivo})...`);
    runAutomationAndRefresh().catch((err) => console.error('[agendador] erro:', err.message));
    return true;
  });

  // verificacao diaria de cabotagem: roda sozinha uma vez por dia, na
  // primeira vez que o painel abre (nao depende de horario fixo)
  const cabotagemConfig = cabotagemDaily.readConfig();
  if (cabotagemConfig && cabotagemConfig.pasta && cabotagemConfig.speColumn && !cabotagemDaily.ranAlreadyToday()) {
    console.log('[scheduler] Rodando verificacao diaria de cabotagem...');
    cabotagemDaily.rodar().catch((err) => console.error('[scheduler] erro na verificacao diaria:', err.message));
  }

  // status diario de embarques: mesma ideia da cabotagem, mas a planilha e
  // local (escolhida pelo usuario), entao so precisa ler e cruzar - sem
  // depender do Outlook
  const statusDiarioConfig = statusDiario.readConfig();
  if (statusDiarioConfig && statusDiarioConfig.filePath && statusDiarioConfig.columnMap && !statusDiario.ranAlreadyToday()) {
    console.log('[scheduler] Rodando status diario de embarques...');
    statusDiario.rodar().catch((err) => console.error('[scheduler] erro no status diario:', err.message));
  }

  // envio automatico do status diario: so manda de verdade se o usuario
  // ligou explicitamente (aba Status Diario) e configurou destinatario(s) e
  // horario - confere a cada minuto se ja passou da hora e ainda nao mandou hoje
  setInterval(() => {
    statusDiario.verificarEnvioAutomatico().catch((err) => console.error('[scheduler] erro no envio automatico:', err.message));
  }, 60 * 1000);
});
