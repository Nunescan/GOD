// Catalogo das colunas que vem do Ravex e podem entrar no relatorio (tela,
// Excel, PDF e e-mail). Quais aparecem e escolha do usuario na tela de
// Configuracoes; "Status" e especial porque leva a cor (verde/amarelo/vermelho).

function extrairDataHora(valor) {
  const m = String(valor || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\D+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const temHora = m[4] !== undefined;
  // previsao so com a data vale ate o fim daquele dia
  return new Date(+m[3], +m[2] - 1, +m[1], temHora ? +m[4] : 23, temHora ? +m[5] : 59);
}

function viagemEncerrada(status) {
  const s = String(status || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return /entreg|concluid|finaliz|cancel/.test(s);
}

/**
 * O Ravex nao exporta uma coluna "atraso": aqui ela e quanto tempo ja passou da
 * previsao de chegada. Vazio quando nao da pra saber (sem previsao) ou quando a
 * viagem ja terminou.
 */
function calcularAtraso(match, agora = new Date()) {
  if (!match || viagemEncerrada(match.status)) return '';
  const previsao = extrairDataHora(match.previsaoChegada);
  if (!previsao) return '';
  const minutos = Math.floor((agora - previsao) / 60000);
  if (minutos <= 0) return 'No prazo';
  const dias = Math.floor(minutos / 1440);
  const horas = Math.floor((minutos % 1440) / 60);
  if (dias > 0) return `${dias}d ${horas}h`;
  if (horas > 0) return `${horas}h ${minutos % 60}min`;
  return `${minutos}min`;
}

// "KM restante" vem pronto do Ravex (numero ou o texto "Sem sinal"). Se nao
// vier, cai pra estimativa em linha reta que ja fica pronta no cache.
function formatarKmRestante(match) {
  if (!match) return '';
  const raw = match.kmRestante;
  if (String(raw || '').trim().toLowerCase() === 'sem sinal') return 'Sem sinal';
  const n = parseFloat(raw);
  if (!Number.isNaN(n)) return `${Math.round(n)} km`;
  return match.estimativa ? `~${match.estimativa.distanciaKm} km` : '';
}

const campo = (nome) => (match) => (match && match[nome]) || '';

const COLUNAS_RAVEX = [
  { id: 'motorista', label: 'Motorista', valor: campo('motorista') },
  { id: 'posicaoAtual', label: 'Posição atual', valor: campo('posicaoAtual') },
  { id: 'kmRestante', label: 'KM restante', valor: formatarKmRestante },
  { id: 'atraso', label: 'Atraso', valor: (match) => calcularAtraso(match) },
  { id: 'previsaoChegada', label: 'Previsão de chegada', valor: campo('previsaoChegada') },
  { id: 'dataSaida', label: 'Data de saída', valor: campo('dataSaida') },
  { id: 'dataPosicao', label: 'Data da posição', valor: campo('dataPosicao') },
  { id: 'velocidade', label: 'Velocidade', valor: campo('velocidade') },
  { id: 'cavalo', label: 'Cavalo', valor: campo('placa') },
  { id: 'carreta', label: 'Carreta', valor: campo('carreta') },
  { id: 'transportadora', label: 'Transportadora', valor: campo('transportadora') },
  { id: 'status', label: 'Status', valor: null }, // calculado pelo relatorio (_status), com cor
];

module.exports = { COLUNAS_RAVEX, calcularAtraso, formatarKmRestante };
