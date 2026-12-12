// Monta assunto e corpo do e-mail a partir do template da tela de Configuracoes.
//
//  - Variaveis GERAIS ({{data}}, {{total}}...) valem pro relatorio inteiro.
//  - Variaveis DA CARGA ({{placa}}, {{status}}...) mudam a cada linha: no corpo,
//    o trecho que usa alguma delas e repetido uma vez por carga; no assunto,
//    os valores sao juntados ("ABC1D23, XYZ9K88 e mais 4").
//  - BLOCOS ({{tabela}}, {{resumo}}, {{cabecalho}}) entram como HTML pronto.

const VARIAVEL = /\{\{\s*([^{}]+?)\s*\}\}/g;

const VARIAVEIS_GERAIS = {
  relatorio: 'Nome do relatório (Pendências, Faturadas, Em Trânsito ou Status Diário de Embarques)',
  data: 'Data de hoje',
  hora: 'Hora do envio',
  total: 'Quantidade de cargas no e-mail',
  encontrados: 'Cargas localizadas no Ravex',
  naoEncontrados: 'Cargas não localizadas no Ravex',
  pendencias: 'Quantidade de pendências',
  faturadas: 'Quantidade de faturadas',
  emTransito: 'Quantidade em trânsito',
  mensagem: 'Mensagem digitada na hora do envio (aba Relatório)',
};
const VARIAVEIS_CARGA = {
  spe: 'SPE / Programação de Transporte',
  placa: 'Placa (cavalo / carreta)',
  status: 'Status da carga',
  motorista: 'Motorista',
  origem: 'Origem',
  destino: 'Destino',
  posicao: 'Posição atual',
  km: 'KM restante',
  atraso: 'Atraso em relação à previsão de chegada',
  previsao: 'Previsão de chegada',
  transportadora: 'Transportadora',
  alerta: 'Motivo do alerta (se houver)',
};
const BLOCOS = {
  cabecalho: 'Faixa colorida com o assunto e a data',
  resumo: 'Linha com os totais',
  tabela: 'Tabela das cargas, com as colunas escolhidas',
};

// "{{Posição Atual}}", "{{posicao_atual}}" e "{{posicaoatual}}" sao a mesma coisa
function chave(nome) {
  return String(nome).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const porChave = (obj) => new Map(Object.entries(obj).map(([k, v]) => [chave(k), v]));
const CHAVES_GERAIS = new Set(Object.keys(VARIAVEIS_GERAIS).map(chave));
const CHAVES_CARGA = new Set(Object.keys(VARIAVEIS_CARGA).map(chave));
const CHAVES_BLOCOS = new Set(Object.keys(BLOCOS).map(chave));

function variaveisUsadas(texto) {
  return [...String(texto).matchAll(VARIAVEL)].map((m) => ({ escrita: m[0], chave: chave(m[1]) }));
}

// as colunas do relatorio tambem valem como variavel da carga (ex: {{Container}})
function variaveisDesconhecidas(texto, colunas = []) {
  const extras = new Set(colunas.map(chave));
  const desconhecidas = variaveisUsadas(texto)
    .filter((v) => !CHAVES_GERAIS.has(v.chave) && !CHAVES_CARGA.has(v.chave) && !CHAVES_BLOCOS.has(v.chave) && !extras.has(v.chave))
    .map((v) => v.escrita);
  return [...new Set(desconhecidas)];
}

function juntar(valores) {
  const unicos = [...new Set(valores.map((v) => String(v ?? '').trim()).filter(Boolean))];
  if (unicos.length <= 3) return unicos.join(', ');
  return `${unicos.slice(0, 3).join(', ')} e mais ${unicos.length - 3}`;
}

/**
 * dados: { gerais: {...}, cargas: [{...}], blocos: {...html} }
 * Variavel que nao existe fica como foi escrita, pra ficar visivel no rascunho.
 * A troca e feita numa passada so: um valor que por acaso contenha "{{...}}"
 * nunca e interpretado como template.
 */
function renderAssunto(template, { gerais, cargas }) {
  const g = porChave(gerais);
  const linhas = cargas.map(porChave);
  return String(template).replace(VARIAVEL, (escrita, nome) => {
    const k = chave(nome);
    if (g.has(k)) return String(g.get(k) ?? '');
    if (linhas.some((l) => l.has(k))) return juntar(linhas.map((l) => l.get(k)));
    return CHAVES_CARGA.has(k) ? '' : escrita;
  }).replace(/\s+/g, ' ').trim();
}

function renderCorpo(template, { gerais, cargas, blocos }) {
  const g = porChave(gerais);
  const b = porChave(blocos);
  const linhasCarga = cargas.map(porChave);
  const ehDaCarga = (k) => !g.has(k) && !b.has(k) && (CHAVES_CARGA.has(k) || linhasCarga.some((l) => l.has(k)));

  // devolve null quando a linha so tinha variaveis e todas vieram vazias (ex:
  // {{mensagem}} em branco) - essa linha some, em vez de deixar um buraco
  const renderLinha = (texto, carga) => {
    let temConteudo = false;
    let temVariavel = false;
    let html = '';
    let pos = 0;
    const literal = (t) => { if (t.trim()) temConteudo = true; html += escapeHtml(t); };
    for (const m of texto.matchAll(VARIAVEL)) {
      literal(texto.slice(pos, m.index));
      pos = m.index + m[0].length;
      temVariavel = true;
      const k = chave(m[1]);
      let valor;
      if (b.has(k)) valor = b.get(k);
      else if (g.has(k)) valor = escapeHtml(g.get(k)).replace(/\n/g, '<br>');
      else if (ehDaCarga(k)) valor = escapeHtml(carga ? carga.get(k) : '');
      else valor = escapeHtml(m[0]);
      if (String(valor).trim()) temConteudo = true;
      html += valor;
    }
    literal(texto.slice(pos));
    if (temVariavel && !temConteudo) return null;
    return html.trim() ? `<div>${html}</div>` : '<div>&nbsp;</div>';
  };

  const linhas = String(template).replace(/\r\n/g, '\n').split('\n');
  const partes = [];
  for (let i = 0; i < linhas.length;) {
    if (!variaveisUsadas(linhas[i]).some((v) => ehDaCarga(v.chave))) {
      partes.push(renderLinha(linhas[i]));
      i += 1;
      continue;
    }
    // linhas seguidas que falam da carga formam um bloco so, repetido inteiro
    const bloco = [];
    while (i < linhas.length && variaveisUsadas(linhas[i]).some((v) => ehDaCarga(v.chave))) {
      bloco.push(linhas[i]);
      i += 1;
    }
    linhasCarga.forEach((carga, n) => {
      if (n > 0 && bloco.length > 1) partes.push('<div>&nbsp;</div>');
      bloco.forEach((linha) => partes.push(renderLinha(linha, carga)));
    });
  }

  // uma linha que sumiu leva junto a linha em branco que vinha depois dela
  const VAZIA = '<div>&nbsp;</div>';
  const final = partes.filter((p, i) => p !== null && !(p === VAZIA && partes[i - 1] === null));
  return `<div style="font-family:'Segoe UI',Arial,Helvetica,sans-serif;max-width:960px;font-size:13.5px;color:#333;">${final.join('\n')}</div>`;
}

module.exports = {
  renderAssunto, renderCorpo, variaveisDesconhecidas, variaveisUsadas, escapeHtml, chave,
  VARIAVEIS_GERAIS, VARIAVEIS_CARGA, BLOCOS,
};
