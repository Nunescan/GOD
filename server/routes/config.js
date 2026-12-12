const express = require('express');
const { lerConfig, salvarConfig, getIntervaloMinutos, ConfigInvalida, CORPO_PADRAO } = require('../services/config');
const { COLUNAS_RAVEX } = require('../services/colunasRavex');
const { variaveisDesconhecidas, VARIAVEIS_GERAIS, VARIAVEIS_CARGA, BLOCOS } = require('../services/emailTemplate');
const { smtpConfigurado } = require('../services/emailSender');
const agendadorRavex = require('../services/agendadorRavex');
const statusDiario = require('../services/statusDiario');

const router = express.Router();

function colunasDoRelatorio() {
  const cfg = statusDiario.readConfig();
  // as do ultimo relatorio E as escolhidas agora (podem ter mudado desde entao)
  const doRelatorio = (cfg && cfg.lastResult && cfg.lastResult.colunas) || [];
  const daPlanilha = (cfg && cfg.colunas) || [];
  return [...doRelatorio, ...daPlanilha, ...COLUNAS_RAVEX.map((c) => c.label)];
}

function avisosDoTemplate({ assunto, corpo }) {
  const desconhecidas = variaveisDesconhecidas(`${assunto}\n${corpo}`, colunasDoRelatorio());
  if (desconhecidas.length === 0) return [];
  return [`Variável não reconhecida: ${desconhecidas.join(', ')} - vai aparecer assim mesmo no e-mail. Se for uma coluna da planilha, marque ela em Cabotagem > Planilha e filtros.`];
}

router.get('/', (req, res) => {
  const config = lerConfig();
  res.json({
    config: { ...config, robo: { ...config.robo, intervaloMinutos: getIntervaloMinutos() } },
    opcoes: {
      colunasRavex: COLUNAS_RAVEX.map(({ id, label }) => ({ id, label })),
      variaveis: { gerais: VARIAVEIS_GERAIS, carga: VARIAVEIS_CARGA, blocos: BLOCOS },
      corpoPadrao: CORPO_PADRAO,
    },
    smtpConfigurado: smtpConfigurado(),
  });
});

router.put('/', (req, res) => {
  try {
    const horarioAntes = lerConfig().robo.horarioExecucao;
    const config = salvarConfig(req.body);
    if (config.robo.horarioExecucao !== horarioAntes) agendadorRavex.aoMudarHorario(config.robo.horarioExecucao);
    res.json({ ok: true, config, avisos: avisosDoTemplate(config.email) });
  } catch (err) {
    res.status(err instanceof ConfigInvalida ? 400 : 500).json({ ok: false, error: err.message });
  }
});

// cargas de mentira, so pra previa funcionar antes do primeiro relatorio
function resultadoDeExemplo() {
  const hoje = new Date();
  const ontem = new Date(hoje.getTime() - 26 * 60 * 60 * 1000).toLocaleString('pt-BR');
  const cargas = [
    { programacao: 'SPE-EXEMPLO-1', placa: 'ABC1D23', carreta: 'DEF4G56', status: 'Em viagem para destino', motorista: 'Motorista Exemplo', origem: 'Itajaí', destino: 'Santos', posicaoAtual: 'Curitiba - PR', kmRestante: '410', previsaoChegada: ontem, grupo: 'transito', classe: 'good' },
    { programacao: 'SPE-EXEMPLO-2', placa: 'XYZ9K88', carreta: 'QWE7R65', status: 'Aguardando alocação', motorista: '', origem: 'Navegantes', destino: 'Suape', posicaoAtual: '', kmRestante: '', previsaoChegada: '', grupo: 'pendencia', classe: 'critical' },
  ];
  return {
    ok: true,
    geradoEm: hoje.toISOString(),
    colunas: ['SPE', 'Origem', 'Destino', 'Placa'],
    colunasPlanilha: ['SPE', 'Origem', 'Destino', 'Placa'],
    total: cargas.length,
    encontrados: cargas.length,
    naoEncontrados: 0,
    resultados: cargas.map((c) => ({
      SPE: c.programacao, Origem: c.origem, Destino: c.destino, Placa: `${c.placa} / ${c.carreta}`,
      _spe: c.programacao, _status: c.status, _statusClasse: c.classe, _grupo: c.grupo, _ravexCompleto: c,
    })),
  };
}

// previa do e-mail com o que esta DIGITADO na tela, sem precisar salvar antes
router.post('/previa-email', (req, res) => {
  try {
    const { assunto, corpo } = req.body || {};
    const template = { assunto: String(assunto || ''), corpo: String(corpo || '') };
    const cfg = statusDiario.readConfig();
    const real = cfg && cfg.lastResult && cfg.lastResult.ok && cfg.lastResult.resultados.length > 0;
    const email = statusDiario.montarEmail(real ? cfg.lastResult : resultadoDeExemplo(), {
      template,
      mensagem: 'Mensagem digitada na hora do envio aparece aqui.',
    });
    res.json({ ok: true, ...email, exemplo: !real, avisos: avisosDoTemplate(template) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
