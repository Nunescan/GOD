const fs = require('fs');
const path = require('path');
const { lerConfig, getIntervaloMinutos } = require('./config');
const { hojeLocal, jaPassouDoHorario } = require('./datas');

// Decide quando o robo do Ravex roda sozinho: num horario fixo por dia e/ou a
// cada N minutos (tela de Configuracoes). Le a configuracao a cada checagem,
// entao mudanca salva na tela vale na hora, sem reiniciar o servidor.

const ESTADO_FILE = path.resolve(__dirname, '../../data/cache/agendador-ravex.json');

function lerUltimoDia() {
  try {
    return JSON.parse(fs.readFileSync(ESTADO_FILE, 'utf-8')).ultimaExecucaoDiaria || null;
  } catch {
    return null;
  }
}

function marcarDia(dia) {
  fs.mkdirSync(path.dirname(ESTADO_FILE), { recursive: true });
  fs.writeFileSync(ESTADO_FILE, JSON.stringify({ ultimaExecucaoDiaria: dia }, null, 2));
}

/**
 * Se o PC estava desligado no horario, roda assim que o painel abrir. Ja quando
 * o usuario ACABA de escolher um horario que hoje ja passou, comeca amanha -
 * salvar uma tela de configuracao nao deve disparar o robo.
 */
function aoMudarHorario(horario) {
  marcarDia(jaPassouDoHorario(horario) ? hojeLocal() : null);
}

/** executar() precisa devolver false se nao deu pra iniciar (robo ja rodando). */
function verificar(executar, estado, agora = Date.now()) {
  const { horarioExecucao } = lerConfig().robo;
  if (jaPassouDoHorario(horarioExecucao, new Date(agora)) && lerUltimoDia() !== hojeLocal(new Date(agora))) {
    if (executar(`horário programado (${horarioExecucao})`) === false) return null;
    marcarDia(hojeLocal(new Date(agora)));
    estado.ultimaExecucao = agora;
    return 'horario';
  }
  const intervalo = getIntervaloMinutos();
  if (intervalo > 0 && agora - estado.ultimaExecucao >= intervalo * 60 * 1000) {
    if (executar(`a cada ${intervalo} min`) === false) return null;
    estado.ultimaExecucao = agora;
    return 'intervalo';
  }
  return null;
}

function iniciar(executar) {
  const estado = { ultimaExecucao: Date.now() };
  const checar = () => {
    try {
      verificar(executar, estado);
    } catch (err) {
      console.error('[agendador] erro:', err.message);
    }
  };
  checar();
  return setInterval(checar, 30 * 1000);
}

module.exports = { iniciar, verificar, aoMudarHorario };
