const fs = require('fs');
const path = require('path');
const { HORARIO_REGEX } = require('./datas');
const { COLUNAS_RAVEX } = require('./colunasRavex');

// Preferencias do painel editadas pela tela de Configuracoes: config.json na
// raiz. Nao guarda senha nenhuma (essas ficam em config/secrets.json ou .env) e
// nao vai pro Git, porque tem e-mail de gente de verdade.
const CONFIG_FILE = process.env.CONFIG_FILE
  ? path.resolve(process.env.CONFIG_FILE)
  : path.resolve(__dirname, '../../config.json');

const CORPO_PADRAO = `{{cabecalho}}

{{mensagem}}

{{resumo}}

{{tabela}}

Este e-mail foi gerado automaticamente pelo Painel Cesar Augusto (sistema de monitoramento de cargas) - não é necessário responder.`;

const PADRAO = {
  email: {
    destinatarios: '',
    assunto: '{{relatorio}} - {{data}}',
    corpo: CORPO_PADRAO,
  },
  robo: {
    horarioExecucao: '', // "HH:MM"; vazio = sem horario fixo
    intervaloMinutos: null, // null = usa AUTO_REFRESH_MINUTES do .env; 0 = desligado
  },
  relatorio: {
    colunasRavex: ['motorista', 'posicaoAtual', 'kmRestante', 'status'],
  },
};

function combinar(salvo) {
  const s = salvo || {};
  return {
    email: { ...PADRAO.email, ...s.email },
    robo: { ...PADRAO.robo, ...s.robo },
    relatorio: { ...PADRAO.relatorio, ...s.relatorio },
  };
}

// primeira vez: aproveita o que ja estava configurado nas telas antigas
function migrarConfigAntiga() {
  const ler = (nome) => {
    try {
      return JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../config', nome), 'utf-8'));
    } catch {
      return {};
    }
  };
  const inicial = combinar({});
  inicial.email.destinatarios = ler('statusDiarioConfig.json').destinatarios || '';
  const minutos = ler('schedule.json').autoRefreshMinutes;
  if (Number.isFinite(minutos) && minutos > 0) inicial.robo.intervaloMinutos = minutos;
  return inicial;
}

function gravar(config) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

function lerConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    const inicial = migrarConfigAntiga();
    gravar(inicial);
    return inicial;
  }
  try {
    return combinar(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')));
  } catch (err) {
    // editado na mao com erro: guarda uma copia antes que um "Salvar" na tela passe por cima
    console.error(`[config] config.json inválido (${err.message}) - usando os valores padrão.`);
    fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.invalido`);
    return combinar({});
  }
}

function separarEmails(texto) {
  return String(texto || '').split(/[;,\n]+/).map((e) => e.trim()).filter(Boolean);
}

class ConfigInvalida extends Error {}

/**
 * Valida e grava as secoes recebidas (as que nao vierem ficam como estavam).
 * Lanca ConfigInvalida com uma mensagem pronta pra mostrar na tela.
 */
function salvarConfig(parcial) {
  const p = parcial || {};
  const atual = lerConfig();
  const nova = combinar({
    email: { ...atual.email, ...p.email },
    robo: { ...atual.robo, ...p.robo },
    relatorio: { ...atual.relatorio, ...p.relatorio },
  });

  const emails = separarEmails(nova.email.destinatarios);
  const errado = emails.find((e) => !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e));
  if (errado) throw new ConfigInvalida(`E-mail inválido: "${errado}"`);

  // quebra de linha no assunto permitiria injetar cabecalhos no e-mail
  const assunto = String(nova.email.assunto || '').replace(/[\r\n]+/g, ' ').trim();
  if (!assunto) throw new ConfigInvalida('O assunto do e-mail não pode ficar vazio');
  const corpo = String(nova.email.corpo || '').replace(/\r\n/g, '\n');
  if (!corpo.trim()) throw new ConfigInvalida('O corpo do e-mail não pode ficar vazio');
  if (corpo.length > 20000) throw new ConfigInvalida('O corpo do e-mail está grande demais (máximo de 20.000 caracteres)');

  const horarioExecucao = String(nova.robo.horarioExecucao || '').trim();
  if (horarioExecucao && !HORARIO_REGEX.test(horarioExecucao)) {
    throw new ConfigInvalida('Horário de execução inválido (use HH:MM, ex: 07:30)');
  }
  let { intervaloMinutos } = nova.robo;
  if (intervaloMinutos !== null) {
    intervaloMinutos = Number(intervaloMinutos);
    if (!Number.isInteger(intervaloMinutos) || intervaloMinutos < 0 || intervaloMinutos > 1440) {
      throw new ConfigInvalida('O intervalo precisa ser um número inteiro de 0 a 1440 minutos');
    }
  }

  if (!Array.isArray(nova.relatorio.colunasRavex)) throw new ConfigInvalida('Lista de colunas inválida');
  const config = {
    email: { destinatarios: emails.join('; '), assunto, corpo },
    robo: { horarioExecucao, intervaloMinutos },
    relatorio: {
      // sempre na ordem do catalogo, sem ids desconhecidos
      colunasRavex: COLUNAS_RAVEX.map((c) => c.id).filter((id) => nova.relatorio.colunasRavex.includes(id)),
    },
  };
  gravar(config);
  return config;
}

// intervalo em minutos entre atualizacoes automaticas do Ravex (0 = desligado)
function getIntervaloMinutos() {
  const salvo = lerConfig().robo.intervaloMinutos;
  if (salvo !== null) return salvo;
  const doEnv = parseInt(process.env.AUTO_REFRESH_MINUTES || '10', 10);
  return Number.isFinite(doEnv) && doEnv >= 0 ? doEnv : 10;
}

module.exports = { lerConfig, salvarConfig, getIntervaloMinutos, separarEmails, ConfigInvalida, CORPO_PADRAO, CONFIG_FILE };
