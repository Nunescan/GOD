const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const ExcelJS = require('exceljs');
const { readCache } = require('./pipeline');
const activityLog = require('./activityLog');
const { lerConfig } = require('./config');
const { COLUNAS_RAVEX } = require('./colunasRavex');
const { renderAssunto, renderCorpo, escapeHtml, chave } = require('./emailTemplate');
const { hojeLocal, jaPassouDoHorario } = require('./datas');
const { enviar } = require('./emailSender');

// pasta sugerida pra guardar a planilha diaria de embarques (Cesar pode
// colocar o arquivo aqui todo dia, ou escolher qualquer outro caminho no PC -
// o que importa e o "filePath" salvo em statusDiarioConfig.json)
const STATUS_DIARIO_DIR = path.resolve(__dirname, '../../data/status-diario');
const CONFIG_FILE = path.resolve(__dirname, '../../config/statusDiarioConfig.json');

// ordem preferida de colunas sugeridas quando a planilha tem esses cabecalhos
// (o pedido original do usuario) - as demais colunas da planilha ficam fora
// da sugestao por padrao, mas continuam disponiveis pra marcar manualmente
const COLUNAS_PREFERIDAS = ['Origem', 'SPE', 'Destino', 'Temp', 'POL', 'Transportador', 'Data Embarque', 'Data chegada', 'Placa', 'Container'];

// status normais/esperados no dia a dia - fica verde por padrao (o usuario
// pode reclassificar qualquer status "livre" na aba Configurações)
const STATUS_VERDE_PADRAO = ['aguardando carregamento', 'faturada', 'em viagem para destino'];

const CORES_PADRAO = {
  good: '#0ca30c', warning: '#fab219', critical: '#e66767',
  cabecalhoFundo: '#131722', cabecalhoTexto: '#d4af37',
};

// minutos de tolerancia pra considerar o cache do Ravex "fresco" antes de
// rodar a verificacao - se estiver mais velho que isso (ou nunca rodou), o
// front dispara a atualizacao do monitoramento primeiro
const MONITORAMENTO_FRESCO_MINUTOS = 10;

function normalize(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

function readConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
  } catch {
    return null;
  }
}

function writeConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// converte o valor de uma celula do SheetJS num valor "plano": datas viram
// texto dd/mm/aaaa na hora (senao "String(date)" nao bate com o regex de
// data mais pra frente), o resto fica como veio
function sheetJsCellToValue(v) {
  if (v instanceof Date) {
    return v.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  return v === undefined || v === null ? '' : v;
}

/**
 * Le qualquer planilha (xlsx, xls, xlsb, csv...) usando o SheetJS - ao
 * contrario do ExcelJS (usado no resto do painel), ele entende varios
 * formatos alem do xlsx, o que e importante aqui porque a planilha diaria as
 * vezes vem em .xlsb (formato binario do Excel, comum em planilhas grandes).
 * Nunca deixa a excecao escapar sem mensagem clara - um arquivo em formato
 * nao suportado nao pode derrubar o servidor inteiro.
 *
 * sheetName (opcional): qual aba ler - por padrao a primeira. A planilha do
 * usuario pode ter varias abas, e os dados de verdade nem sempre estao na
 * primeira - por isso listamos todas em "sheetNames" pra tela deixar escolher.
 */
function lerPlanilha(filePath, sheetName) {
  let workbook;
  try {
    workbook = XLSX.readFile(filePath, { cellDates: true });
  } catch (err) {
    throw new Error(`Não consegui abrir esse arquivo como planilha (formato não suportado ou arquivo corrompido). Detalhe: ${err.message}`);
  }
  const sheetNames = workbook.SheetNames || [];
  const nomeUsado = (sheetName && sheetNames.includes(sheetName)) ? sheetName : sheetNames[0];
  if (!nomeUsado) return { headers: [], rows: [], sheetNames };
  const sheet = workbook.Sheets[nomeUsado];
  const raw = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: true });
  const headers = raw.length > 0 ? Object.keys(raw[0]) : [];
  const rows = raw.map((row) => {
    const obj = {};
    headers.forEach((h) => { obj[h] = sheetJsCellToValue(row[h]); });
    return obj;
  });
  return { headers, rows, sheetNames, sheetName: nomeUsado };
}

// extrai dia/mes/ano de uma celula, seja ela data real (ja formatada em
// dd/mm/aaaa por sheetJsCellToValue) ou um texto solto nesse mesmo formato
function extractDMY(value) {
  const s = String(value || '').trim();
  const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  return { d: parseInt(m[1], 10), mo: parseInt(m[2], 10), y: parseInt(m[3], 10) };
}

// deixa qualquer celula pronta pra exibir: se for uma data (real ou texto em
// dd/mm/aaaa), mostra só "dd/mm/aaaa" (sem hora); qualquer outro valor so vira
// texto aparado. Como nao sabemos de antemao quais colunas escolhidas sao
// datas (colunas sao livres, escolhidas pelo usuario), aplicamos em todas -
// e inofensivo pra quem nao e data.
function formatCellValue(value) {
  const dmy = extractDMY(value);
  if (!dmy) return String(value || '').trim();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(dmy.d)}/${pad(dmy.mo)}/${dmy.y}`;
}

function isToday(value) {
  const dmy = extractDMY(value);
  if (!dmy) return false;
  const now = new Date();
  return dmy.d === now.getDate() && dmy.mo === now.getMonth() + 1 && dmy.y === now.getFullYear();
}

// transforma {d,mo,y} num numero comparavel (aaaammdd) - so pra dar pra usar
// >=/<= entre duas datas sem se preocupar com fuso horario
function dmyParaNumero(dmy) {
  return dmy ? dmy.y * 10000 + dmy.mo * 100 + dmy.d : null;
}

// avalia uma condicao de filtro configuravel contra uma linha da planilha -
// os tipos de data aceitam qualquer data configurada (nao so "hoje"), pra
// poder filtrar por uma data especifica, um intervalo, ou "a partir de"/"ate"
function avaliarFiltro(row, filtro) {
  const raw = row[filtro.coluna];
  const valorNorm = normalize(raw);
  switch (filtro.tipo) {
    case 'igual': return valorNorm === normalize(filtro.valor);
    case 'diferente': return valorNorm !== normalize(filtro.valor);
    case 'contem': return valorNorm.includes(normalize(filtro.valor));
    case 'nao_contem': return !valorNorm.includes(normalize(filtro.valor));
    case 'vazio': return valorNorm === '';
    case 'nao_vazio': return valorNorm !== '';
    case 'data_hoje': return isToday(raw);
    case 'data_igual': {
      const alvo = dmyParaNumero(extractDMY(filtro.valor));
      const cel = dmyParaNumero(extractDMY(raw));
      return alvo !== null && cel !== null && alvo === cel;
    }
    case 'data_a_partir_de': {
      const alvo = dmyParaNumero(extractDMY(filtro.valor));
      const cel = dmyParaNumero(extractDMY(raw));
      return alvo !== null && cel !== null && cel >= alvo;
    }
    case 'data_ate': {
      const alvo = dmyParaNumero(extractDMY(filtro.valor));
      const cel = dmyParaNumero(extractDMY(raw));
      return alvo !== null && cel !== null && cel <= alvo;
    }
    case 'data_entre': {
      const [deStr, ateStr] = String(filtro.valor || '').split(';');
      const de = dmyParaNumero(extractDMY(deStr));
      const ate = dmyParaNumero(extractDMY(ateStr));
      const cel = dmyParaNumero(extractDMY(raw));
      return de !== null && ate !== null && cel !== null && cel >= de && cel <= ate;
    }
    default: return true;
  }
}

// "KM restante" vem literalmente como o texto "Sem sinal" quando o
// rastreador nao esta reportando (em vez de um numero) - e o sinal mais
// direto que o Ravex da pra dizer "falta espelhamento"
function semSinal(match) {
  return Boolean(match) && normalize(match.kmRestante) === 'sem sinal';
}

// quantos dias inteiros se passaram desde a ultima posicao conhecida - null
// se nao da pra saber (sem sinal, ou nunca teve posicao)
function diasDesdeUltimaPosicao(match) {
  if (!match || !match.dataPosicao) return null;
  const dmy = extractDMY(match.dataPosicao);
  if (!dmy) return null;
  const dataPos = new Date(dmy.y, dmy.mo - 1, dmy.d);
  const hoje = new Date();
  const hojeSoData = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  return Math.round((hojeSoData - dataPos) / (1000 * 60 * 60 * 24));
}

const ESPELHAMENTO_DIAS_TOLERANCIA = 1;

function precisaEspelhamento(match) {
  if (!match) return false;
  if (semSinal(match)) return true;
  const dias = diasDesdeUltimaPosicao(match);
  return dias !== null && dias >= ESPELHAMENTO_DIAS_TOLERANCIA;
}

// KM restante em numero puro (null se sem sinal/sem valor) - usado pra
// decidir se a carga esta "chegando" (0 a 10km, regra do usuario)
function kmRestanteNumero(match) {
  if (!match || semSinal(match)) return null;
  const raw = match.kmRestante;
  if (raw === '' || raw === undefined || raw === null) return null;
  const n = parseFloat(raw);
  return Number.isNaN(n) ? null : n;
}

const KM_CHEGANDO_LIMITE = 10;

// de 0 a 10km do destino conta como "chegando" - fica verde, status vira
// "Aguardando carregar", e a coluna de data de chegada (se existir no relatorio) e
// atualizada pra hoje
function chegandoAoDestino(match) {
  const km = kmRestanteNumero(match);
  return km !== null && km >= 0 && km <= KM_CHEGANDO_LIMITE;
}

// alerta separado (independente do _alerta principal) especifico pra posicao
// sem sinal ou desatualizada - "escrever que precisa de espelhamento,
// contatar a transportadora"
function motivoEspelhamento(match) {
  if (!match) return null;
  if (semSinal(match)) return 'Sem sinal - falta espelhamento, contate a transportadora.';
  const dias = diasDesdeUltimaPosicao(match);
  if (dias !== null && dias >= ESPELHAMENTO_DIAS_TOLERANCIA) {
    return `Posição desatualizada há ${dias} dia(s) - falta espelhamento, contate a transportadora.`;
  }
  return null;
}

// substring, nao igualdade exata: o Ravex tem variacoes como "Aguardando
// alocação" e "Aguardando alocação fora do prazo" - as duas contam
function ehAguardandoAlocacao(status) {
  return normalize(status).includes('aguardando alocacao');
}

function ehFaturada(status) {
  return normalize(status).includes('faturad');
}

// compara a placa que a PLANILHA do usuario tem pra essa linha com a placa
// real do Ravex (cavalo/carreta) - so compara se a planilha tiver algo
// preenchido (celula vazia = "ainda nao sei", nao e um erro)
function comparaPlacas(valorPlanilha, match) {
  if (!valorPlanilha || !match) return null;
  const cavaloRavex = normalize(match.placa || '').replace(/\s/g, '');
  const carretaRavex = normalize(match.carreta || '').replace(/\s/g, '');
  if (!cavaloRavex && !carretaRavex) return null; // Ravex ainda nao tem placa nenhuma - nada pra comparar ainda

  const partesPlanilha = String(valorPlanilha).split('/').map((s) => normalize(s).replace(/\s/g, '')).filter(Boolean);
  const placasRavex = [cavaloRavex, carretaRavex].filter(Boolean);
  const bateu = partesPlanilha.length > 0 && partesPlanilha.every((p) => placasRavex.includes(p));
  if (bateu) return null;

  const ravexTexto = [match.placa, match.carreta].filter(Boolean).join(' / ');
  return `Placa informada ("${valorPlanilha}") é diferente da placa no Ravex ("${ravexTexto}") - confira e corrija.`;
}

// so os status "livres" (Em viagem, ou qualquer outro nome que apareca no
// Ravex) sao reclassificaveis pelo usuario - "aguardando alocação", "nao
// encontrada" e a checagem de espelhamento ficam sempre com a mesma regra,
// porque sao alertas operacionais ligados a funcionalidades do painel (o
// botao de Alocar so aparece pra "aguardando alocação", por exemplo), nao
// so uma preferencia de cor
function listasDeStatus(cfg) {
  const c = cfg || {};
  const verdes = (c.statusVerde && c.statusVerde.length ? c.statusVerde : STATUS_VERDE_PADRAO).map(normalize);
  const vermelhos = (c.statusVermelho && c.statusVermelho.length ? c.statusVermelho : []).map(normalize);
  return { verdes, vermelhos };
}

function classificarStatus(status, encontrado, match, cfg, chegando) {
  if (!encontrado) return 'critical';
  if (ehAguardandoAlocacao(status)) return 'critical';
  if (chegando) return 'good';
  const s = normalize(status);
  const { verdes, vermelhos } = listasDeStatus(cfg);
  if (vermelhos.includes(s)) return 'critical';
  if (precisaEspelhamento(match)) return 'warning';
  if (verdes.includes(s)) return 'good';
  return 'warning';
}

// explica pro usuario, em texto, por que essa linha ficou vermelha - fica
// vazio quando nao tem nada de errado (o espelhamento tem seu proprio campo,
// _espelhamentoAlerta, separado deste)
function motivoAlerta(status, encontrado, match, cfg) {
  if (!encontrado) return 'SPE não encontrada no Ravex (confira se o número está certo ou se ela já existe por lá).';
  if (ehAguardandoAlocacao(status)) return 'Aguardando alocação - ainda sem caminhão/motorista definido no Ravex.';
  const s = normalize(status);
  const { vermelhos } = listasDeStatus(cfg);
  if (vermelhos.includes(s)) return `${status} - configurado como alerta vermelho.`;
  return null;
}

// define em qual dos 3 relatorios essa linha entra: Faturadas (pra mandar
// separado), Pendencias (vermelho/amarelo/placa errada - precisa de acao) ou
// Em transito (tudo certo, so acompanhando ate chegar)
function definirGrupo(status, encontrado, match, placaAlerta, chegando) {
  if (ehFaturada(status)) return 'faturada';
  if (chegando) return 'transito';
  if (!encontrado || ehAguardandoAlocacao(status) || placaAlerta) return 'pendencia';
  if (precisaEspelhamento(match)) return 'pendencia';
  return 'transito';
}

function paletaCores(cfg) {
  const c = (cfg && cfg.coresStatus) || {};
  return { ...CORES_PADRAO, ...c };
}

// clareia uma cor (mistura com branco) pra usar de fundo suave atras do
// texto na cor forte - o Excel/e-mail tem fundo branco, entao a mistura e
// direto com branco (diferente do tema escuro do painel, que usa rgba)
function hexParaSuave(hex, opacidade = 0.18) {
  const h = String(hex || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return '#f0f0f0';
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const mix = (canal) => Math.round(canal * opacidade + 255 * (1 - opacidade));
  return `#${[r, g, b].map((canal) => mix(canal).toString(16).padStart(2, '0')).join('')}`;
}

function hexParaArgb(hex) {
  const h = String(hex || '').replace('#', '');
  return /^[0-9a-fA-F]{6}$/.test(h) ? `FF${h.toUpperCase()}` : 'FF000000';
}

function detectSpeColumn(headers) {
  const normalizedHeaders = headers.map(normalize);
  const idx = normalizedHeaders.findIndex((h) => h.includes('spe'));
  return idx >= 0 ? headers[idx] : null;
}

// prefere a ordem de colunas pedida originalmente (Origem, SPE, Destino...) -
// so entram as que realmente existem na planilha; se nenhuma bater, sugere
// tudo (menos Doc, que normalmente e so filtro)
function sugerirColunas(headers) {
  const encontradas = COLUNAS_PREFERIDAS.filter((pref) => headers.some((h) => normalize(h) === normalize(pref)))
    .map((pref) => headers.find((h) => normalize(h) === normalize(pref)));
  if (encontradas.length > 0) return encontradas;
  return headers.filter((h) => !normalize(h).includes('doc'));
}

// so um chute inicial de filtros (Doc = OK, embarque = hoje) pra quando o
// usuario configura a planilha pela primeira vez - ele pode mudar tudo depois
function sugerirFiltros(headers) {
  const normalizedHeaders = headers.map(normalize);
  const sugestoes = [];
  const docIdx = normalizedHeaders.findIndex((h) => h.includes('doc'));
  if (docIdx >= 0) sugestoes.push({ coluna: headers[docIdx], tipo: 'igual', valor: 'OK' });
  const embarqueIdx = normalizedHeaders.findIndex((h) => h.includes('embarque'));
  if (embarqueIdx >= 0) sugestoes.push({ coluna: headers[embarqueIdx], tipo: 'data_hoje' });
  return sugestoes;
}

/**
 * Le so o cabecalho + uma previa, com chutes iniciais (coluna da SPE, colunas
 * sugeridas pro relatorio, filtros sugeridos) pra tela deixar o usuario
 * confirmar/ajustar antes de salvar.
 */
function preview(filePath, sheetName) {
  if (!fs.existsSync(filePath)) return { ok: false, error: 'Arquivo não encontrado' };
  try {
    const { headers, rows, sheetNames, sheetName: usada } = lerPlanilha(filePath, sheetName);
    if (headers.length === 0) return { ok: false, error: 'Essa planilha parece estar vazia (sem cabeçalho na primeira linha).', sheetNames };
    return {
      ok: true,
      headers,
      sheetNames,
      sheetName: usada,
      speColumnSugerida: detectSpeColumn(headers),
      colunasSugeridas: sugerirColunas(headers),
      filtrosSugeridos: sugerirFiltros(headers),
      preview: rows.slice(0, 5),
      total: rows.length,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

const COLUNAS_DE_VALOR = COLUNAS_RAVEX.filter((c) => c.valor);
const LABELS_RAVEX = new Set(COLUNAS_DE_VALOR.map((c) => c.label));

// Motorista/Posição atual/KM restante sempre vem do Ravex, mesmo que a planilha
// tenha uma coluna com esse nome. As outras so preenchem o que a planilha nao
// tem, pra nunca apagar um dado que o usuario trouxe de la.
const SEMPRE_DO_RAVEX = new Set(['motorista', 'posicaoAtual', 'kmRestante']);

// grava na linha TODAS as colunas do Ravex, nao so as escolhidas: assim mudar a
// escolha em Configuracoes vale na hora pro relatorio que ja esta na tela
function preencherColunasRavex(entry, match, colunasPlanilha) {
  const daPlanilha = new Set(colunasPlanilha.map(normalize));
  COLUNAS_DE_VALOR.forEach((c) => {
    if (SEMPRE_DO_RAVEX.has(c.id) || !daPlanilha.has(normalize(c.label))) entry[c.label] = c.valor(match);
  });
}

// colunas que vieram da planilha - em relatorio salvo por uma versao antiga,
// descobre tirando as que o painel acrescentava
function colunasDaPlanilha(resultado) {
  return resultado.colunasPlanilha || resultado.colunas.filter((c) => !LABELS_RAVEX.has(c));
}

/**
 * Aplica a escolha de colunas da tela de Configuracoes. Chamado na saida
 * (tela, Excel, PDF, e-mail), nunca gravado junto com o relatorio.
 */
function aplicarColunas(resultado) {
  if (!resultado || !resultado.resultados) return resultado;
  const escolhidas = new Set(lerConfig().relatorio.colunasRavex);
  const base = colunasDaPlanilha(resultado);
  const jaTem = new Set(base.map(normalize));
  const doRavex = COLUNAS_DE_VALOR
    .filter((c) => escolhidas.has(c.id) && !jaTem.has(normalize(c.label)))
    .map((c) => c.label);
  return {
    ...resultado,
    colunas: [...base, ...doRavex],
    mostrarStatus: escolhidas.has('status'),
    resultados: resultado.resultados.map((r) => {
      const completa = { ...r };
      COLUNAS_DE_VALOR.forEach((c) => {
        if (completa[c.label] === undefined) completa[c.label] = c.valor(r._ravexCompleto);
      });
      return completa;
    }),
  };
}

/**
 * Processa uma SPE contra o cache do Ravex e monta a linha do relatorio -
 * usado tanto no rodar() completo (varrendo a planilha inteira) quanto na
 * reverificacao de uma linha isolada (depois que o usuario preenche uma
 * placa que faltava, por exemplo). "valoresPlanilha" e um objeto com os
 * valores brutos por coluna (da planilha, ou da propria linha ja editada).
 */
function processarSpe({ spe, colunas, speColuna, valoresPlanilha, cfg, bySpe }) {
  const match = spe ? bySpe.get(spe.toLowerCase()) : null;
  const encontrado = Boolean(match);
  const statusBase = match ? (match.status || 'Sem status no Ravex') : 'Não encontrada no Ravex';
  const chegando = chegandoAoDestino(match);

  const entry = {};
  let placaAlerta = null;
  colunas.forEach((col) => {
    if (col === speColuna) {
      entry[col] = spe;
    } else if (normalize(col) === 'placa') {
      const placaPlanilha = formatCellValue(valoresPlanilha[col]);
      const placaRavex = match ? [match.placa, match.carreta].filter(Boolean).join(' / ') : '';
      // a placa de verdade (cavalo/carreta) vem do Ravex assim que a SPE e
      // alocada - antes disso, cai pro que a propria planilha tiver (fica
      // editavel na tela pra anotar manualmente antes da alocacao existir)
      entry[col] = placaRavex || placaPlanilha;
      if (placaPlanilha) placaAlerta = comparaPlacas(placaPlanilha, match);
    } else if (chegando && normalize(col).includes('data chegada')) {
      // 0-10km do destino: a data de chegada vira hoje (chegou/esta chegando de verdade)
      entry[col] = new Date().toLocaleDateString('pt-BR');
    } else {
      entry[col] = formatCellValue(valoresPlanilha[col]);
    }
  });

  preencherColunasRavex(entry, match, colunas);
  entry._encontrado = encontrado;
  entry._status = chegando ? 'Aguardando carregar' : statusBase;
  entry._statusClasse = classificarStatus(statusBase, encontrado, match, cfg, chegando);
  entry._alerta = motivoAlerta(statusBase, encontrado, match, cfg);
  entry._espelhamentoAlerta = motivoEspelhamento(match);
  entry._placaAlerta = placaAlerta;
  entry._grupo = definirGrupo(statusBase, encontrado, match, placaAlerta, chegando);
  entry._spe = spe;
  entry._ravexCompleto = match || null;
  return entry;
}

/**
 * Le a planilha configurada, aplica os filtros configurados (todos precisam
 * bater - "E" logico), e cruza cada SPE com o cache mais recente do Ravex
 * (data/cache/latest.json) pra saber o status atual e a placa/carreta reais
 * de cada uma (a Placa da planilha e so um plano - a de verdade e a do Ravex,
 * que so existe depois que a SPE e alocada).
 */
async function rodar() {
  const cfg = readConfig();
  if (!cfg || !cfg.filePath || !cfg.speColumn || !cfg.colunas || cfg.colunas.length === 0) {
    return { ok: false, error: 'Configure a planilha, a coluna da SPE e as colunas do relatório antes de rodar (aba Status Diário > Planilha e filtros)' };
  }
  if (!fs.existsSync(cfg.filePath)) {
    return { ok: false, error: `Planilha não encontrada: ${cfg.filePath}` };
  }

  let rows;
  try {
    ({ rows } = lerPlanilha(cfg.filePath, cfg.sheetName));
  } catch (err) {
    activityLog.add({ tipo: 'status-diario', titulo: 'Falha ao ler planilha do status diário', detalhe: err.message, ok: false });
    return { ok: false, error: err.message };
  }

  const filtros = cfg.filtros || [];
  const filtradas = rows.filter((row) => filtros.every((f) => avaliarFiltro(row, f)));

  const cache = readCache();
  const bySpe = new Map();
  if (cache) {
    cache.rows.forEach((r) => {
      if (r.programacao) bySpe.set(r.programacao.trim().toLowerCase(), r);
    });
  }

  const resultados = filtradas.map((row) => {
    const spe = String(row[cfg.speColumn] || '').trim();
    return processarSpe({ spe, colunas: cfg.colunas, speColuna: cfg.speColumn, valoresPlanilha: row, cfg, bySpe });
  });

  const hoje = hojeLocal();
  const resultado = {
    ok: true,
    modo: 'planilha',
    geradoEm: new Date().toISOString(),
    colunas: cfg.colunas,
    colunasPlanilha: cfg.colunas,
    total: resultados.length,
    encontrados: resultados.filter((r) => r._encontrado).length,
    naoEncontrados: resultados.filter((r) => !r._encontrado).length,
    pendencias: resultados.filter((r) => r._grupo === 'pendencia').length,
    faturadas: resultados.filter((r) => r._grupo === 'faturada').length,
    emTransito: resultados.filter((r) => r._grupo === 'transito').length,
    resultados,
  };

  cfg.lastRunDate = hoje;
  cfg.lastAutoCheckDate = hoje;
  cfg.lastResult = resultado;
  writeConfig(cfg);

  activityLog.add({
    tipo: 'status-diario',
    titulo: 'Status diário de embarques verificado',
    detalhe: `${resultado.total} linha(s) apos os filtros: ${resultado.encontrados} localizada(s) no Ravex.`,
    ok: true,
  });

  return aplicarColunas(resultado);
}

// mapeia uma coluna do relatorio (nome livre, igual o da planilha) pro campo
// correspondente do Ravex, quando existir - usado na busca manual, que nao
// tem planilha nenhuma por tras, so o que o Ravex sabe
function valorRavexParaColuna(col, match) {
  const key = normalize(col);
  if (!match) return '';
  if (key === 'origem') return match.origem || '';
  if (key === 'destino') return match.destino || '';
  if (key === 'placa') return [match.placa, match.carreta].filter(Boolean).join(' / ');
  if (key === 'transportador' || key === 'transportadora') return match.transportadora || '';
  if (key === 'posicao atual' || key === 'posição atual') return match.posicaoAtual || '';
  if (key === 'data chegada' || key === 'previsao chegada' || key === 'previsão chegada') return match.previsaoChegada || '';
  if (key === 'data saida' || key === 'data saída') return match.dataSaida || '';
  // Temp, POL, Container, Data Embarque etc so existem na planilha de
  // origem - na busca manual (sem planilha) ficam em branco, editaveis
  return '';
}

// segunda opcao: em vez de ler planilha nenhuma, o usuario so cola uma lista
// de SPEs (uma por linha, ou separadas por virgula/ponto-e-virgula) e cada
// uma e cruzada direto com o Ravex. Devolve exatamente no mesmo formato
// (mesmas colunas) do modo planilha - se ja tiver uma planilha configurada,
// usa as colunas escolhidas nela; senao, usa a lista padrao.
function lookupSpeManual(textoLista) {
  const speList = String(textoLista || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const cfg = readConfig() || {};
  const speColuna = (cfg.colunas || []).find((c) => normalize(c) === 'spe') || cfg.speColumn || 'SPE';
  const colunasBase = (cfg.colunas && cfg.colunas.length) ? cfg.colunas : COLUNAS_PREFERIDAS;

  const cache = readCache();
  const bySpe = new Map();
  if (cache) {
    cache.rows.forEach((r) => {
      if (r.programacao) bySpe.set(r.programacao.trim().toLowerCase(), r);
    });
  }

  const resultados = speList.map((spe) => {
    const match = bySpe.get(spe.toLowerCase());
    const encontrado = Boolean(match);
    const statusBase = match ? (match.status || 'Sem status no Ravex') : 'Não encontrada no Ravex';
    const chegando = chegandoAoDestino(match);

    const entry = {};
    colunasBase.forEach((col) => {
      entry[col] = (normalize(col) === normalize(speColuna) || normalize(col) === 'spe') ? spe : valorRavexParaColuna(col, match);
    });
    preencherColunasRavex(entry, match, colunasBase);
    entry._encontrado = encontrado;
    entry._status = chegando ? 'Aguardando carregar' : statusBase;
    entry._statusClasse = classificarStatus(statusBase, encontrado, match, cfg, chegando);
    entry._alerta = motivoAlerta(statusBase, encontrado, match, cfg);
    entry._espelhamentoAlerta = motivoEspelhamento(match);
    entry._placaAlerta = null;
    entry._grupo = definirGrupo(statusBase, encontrado, match, null, chegando);
    entry._spe = spe;
    entry._ravexCompleto = match || null;
    return entry;
  });

  const resultado = {
    ok: true,
    modo: 'manual',
    geradoEm: new Date().toISOString(),
    colunas: colunasBase,
    colunasPlanilha: colunasBase,
    total: resultados.length,
    encontrados: resultados.filter((r) => r._encontrado).length,
    naoEncontrados: resultados.filter((r) => !r._encontrado).length,
    pendencias: resultados.filter((r) => r._grupo === 'pendencia').length,
    faturadas: resultados.filter((r) => r._grupo === 'faturada').length,
    emTransito: resultados.filter((r) => r._grupo === 'transito').length,
    resultados,
  };

  cfg.lastRunDate = hojeLocal();
  cfg.lastResult = resultado;
  writeConfig(cfg);

  activityLog.add({
    tipo: 'status-diario',
    titulo: 'Lista manual de SPEs verificada',
    detalhe: `${resultado.total} SPE(s): ${resultado.encontrados} localizada(s) no Ravex.`,
    ok: true,
  });

  return aplicarColunas(resultado);
}

// salva edicoes manuais feitas na tela em cima do ultimo relatorio (o usuario
// pode corrigir/completar valores antes de exportar ou mandar por e-mail)
// devolve uma copia do resultado so com as linhas de um grupo (pendencia,
// faturada, transito) - usado pra exportar/enviar cada relatorio separado
function filtrarPorGrupo(resultado, grupo) {
  if (!grupo) return resultado;
  const resultados = resultado.resultados.filter((r) => r._grupo === grupo);
  return {
    ...resultado,
    resultados,
    total: resultados.length,
    encontrados: resultados.filter((r) => r._encontrado).length,
    naoEncontrados: resultados.filter((r) => !r._encontrado).length,
  };
}

// restringe o resultado a uma lista especifica de SPEs - usado quando o
// usuario filtrou uma das tabelas na tela e quer exportar/mandar so o que
// esta visivel ali, sem misturar com o resto do grupo
function filtrarPorSpes(resultado, spes) {
  if (!Array.isArray(spes) || spes.length === 0) return resultado;
  const set = new Set(spes.map((s) => String(s).trim().toUpperCase()).filter(Boolean));
  if (set.size === 0) return resultado;
  const resultados = resultado.resultados.filter((r) => set.has(String(r._spe || r.SPE || '').trim().toUpperCase()));
  return {
    ...resultado,
    resultados,
    total: resultados.length,
    encontrados: resultados.filter((r) => r._encontrado).length,
    naoEncontrados: resultados.filter((r) => !r._encontrado).length,
  };
}

// recalcula os totais/contagens por grupo de um resultado - chamado sempre
// que resultados muda (edicao manual, exclusao, reverificacao de 1 linha)
function recalcularContagens(resultado) {
  resultado.total = resultado.resultados.length;
  resultado.encontrados = resultado.resultados.filter((r) => r._encontrado).length;
  resultado.naoEncontrados = resultado.resultados.filter((r) => !r._encontrado).length;
  resultado.pendencias = resultado.resultados.filter((r) => r._grupo === 'pendencia').length;
  resultado.faturadas = resultado.resultados.filter((r) => r._grupo === 'faturada').length;
  resultado.emTransito = resultado.resultados.filter((r) => r._grupo === 'transito').length;
  return resultado;
}

function salvarEdicao(resultadosEditados) {
  const cfg = readConfig();
  if (!cfg || !cfg.lastResult) return { ok: false, error: 'Nenhum relatório pra editar ainda' };
  const totalAntes = cfg.lastResult.resultados.length;
  cfg.lastResult.resultados = resultadosEditados;
  recalcularContagens(cfg.lastResult);
  writeConfig(cfg);

  const removidas = totalAntes - resultadosEditados.length;
  activityLog.add({
    tipo: 'status-diario',
    titulo: 'Relatório editado manualmente',
    detalhe: removidas > 0 ? `${removidas} linha(s) removida(s). ${resultadosEditados.length} restante(s).` : `${resultadosEditados.length} linha(s) atualizada(s).`,
    ok: true,
  });

  return { ok: true, resultado: aplicarColunas(cfg.lastResult) };
}

/**
 * Reverifica UMA linha do relatorio atual contra o cache mais recente do
 * Ravex, sem precisar reler a planilha nem rodar tudo de novo - usado depois
 * que o usuario preenche uma informacao que faltava (ex: a placa) numa linha
 * que estava em Pendencias, pra conferir na hora se bateu.
 */
function reverificarLinha(entradaAtual) {
  const cfg = readConfig();
  if (!cfg || !cfg.lastResult) return { ok: false, error: 'Nenhum relatório carregado ainda' };

  const speColuna = cfg.lastResult.modo === 'manual' ? 'SPE' : cfg.speColumn;
  const spe = String(entradaAtual._spe || entradaAtual[speColuna] || entradaAtual.SPE || '').trim();
  if (!spe) return { ok: false, error: 'Não consegui identificar a SPE dessa linha' };

  const cache = readCache();
  const bySpe = new Map();
  if (cache) {
    cache.rows.forEach((r) => {
      if (r.programacao) bySpe.set(r.programacao.trim().toLowerCase(), r);
    });
  }

  const colunasExibicao = colunasDaPlanilha(cfg.lastResult);
  const novaEntry = processarSpe({ spe, colunas: colunasExibicao, speColuna, valoresPlanilha: entradaAtual, cfg, bySpe });

  const idx = cfg.lastResult.resultados.findIndex((r) => (r._spe || r.SPE) === spe);
  if (idx >= 0) cfg.lastResult.resultados[idx] = novaEntry;
  else cfg.lastResult.resultados.push(novaEntry);
  recalcularContagens(cfg.lastResult);
  writeConfig(cfg);

  activityLog.add({
    tipo: 'status-diario',
    titulo: `SPE ${spe} reverificada no Ravex`,
    detalhe: `Status: ${novaEntry._status}${novaEntry._placaAlerta ? ' — ' + novaEntry._placaAlerta : ''}`,
    ok: true,
  });

  return { ok: true, entry: novaEntry, resultado: aplicarColunas(cfg.lastResult) };
}

function getStatus() {
  const cfg = readConfig();
  return {
    configured: Boolean(cfg && cfg.filePath && cfg.speColumn && cfg.colunas && cfg.colunas.length),
    filePath: cfg ? cfg.filePath : null,
    sheetName: cfg ? cfg.sheetName || null : null,
    speColumn: cfg ? cfg.speColumn : null,
    colunas: cfg ? cfg.colunas || [] : [],
    filtros: cfg ? cfg.filtros || [] : [],
    lastRunDate: cfg ? cfg.lastRunDate : null,
    lastResult: cfg ? aplicarColunas(cfg.lastResult) : null,
    destinatarios: lerConfig().email.destinatarios,
    envioAutomatico: cfg ? Boolean(cfg.envioAutomatico) : false,
    horaEnvio: cfg ? cfg.horaEnvio || '' : '',
    anexarExcel: cfg ? cfg.anexarExcel !== false : true,
    anexarPdf: cfg ? Boolean(cfg.anexarPdf) : false,
    enviouHoje: ranAutoSendToday(),
    statusVerde: (cfg && cfg.statusVerde && cfg.statusVerde.length) ? cfg.statusVerde : STATUS_VERDE_PADRAO,
    statusVermelho: cfg ? cfg.statusVermelho || [] : [],
    coresStatus: paletaCores(cfg),
  };
}

function ranAlreadyToday() {
  const cfg = readConfig();
  return Boolean(cfg && cfg.lastAutoCheckDate === hojeLocal());
}

// O Outlook Desktop renderiza HTML de e-mail com o motor do Word, que ignora
// flexbox/grid e boa parte do CSS moderno - por isso os blocos abaixo usam
// <table> pra tudo, ate pro layout: e o que aparece igual em qualquer versao.
function blocoTabela(resultado, cores) {
  const headers = [...resultado.colunas, ...(resultado.mostrarStatus ? ['Status'] : [])];
  const corBadge = {
    good: { bg: hexParaSuave(cores.good), fg: cores.good },
    warning: { bg: hexParaSuave(cores.warning), fg: cores.warning },
    critical: { bg: hexParaSuave(cores.critical), fg: cores.critical },
  };

  const linhas = resultado.resultados.map((r, i) => {
    const zebra = i % 2 === 1 ? '#f7f7f9' : '#ffffff';
    const celulas = resultado.colunas.map((c) => `<td style="padding:8px 12px;border-bottom:1px solid #ececec;background:${zebra};font-size:12.5px;color:#333;">${escapeHtml(r[c])}</td>`).join('');
    const cor = corBadge[r._statusClasse] || corBadge.warning;
    const status = resultado.mostrarStatus
      ? `<td style="padding:8px 12px;border-bottom:1px solid #ececec;font-weight:600;background:${cor.bg};color:${cor.fg};font-size:12.5px;">${escapeHtml(r._status)}</td>`
      : '';
    return `<tr>${celulas}${status}</tr>`;
  }).join('');

  const headHtml = headers.map((h) => `<th style="padding:11px 12px;background:${cores.cabecalhoFundo};color:${cores.cabecalhoTexto};text-align:left;font-size:12px;letter-spacing:0.02em;">${escapeHtml(h)}</th>`).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><thead><tr>${headHtml}</tr></thead><tbody>${linhas}</tbody></table>`;
}

function blocoResumo(resultado, cores) {
  return `<table role="presentation" cellpadding="0" cellspacing="0"><tr>
    <td style="padding:6px 18px 6px 0;font-size:12.5px;color:#666;">📋 Total: <b style="color:#1a1a1a;">${resultado.total}</b></td>
    <td style="padding:6px 18px 6px 0;font-size:12.5px;color:#666;">✅ No Ravex: <b style="color:${cores.good};">${resultado.encontrados}</b></td>
    <td style="padding:6px 0;font-size:12.5px;color:#666;">⛔ Não encontrada: <b style="color:${cores.critical};">${resultado.naoEncontrados}</b></td>
  </tr></table>`;
}

function blocoCabecalho(resultado, cores, titulo) {
  const dataFormatada = new Date(resultado.geradoEm).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${cores.cabecalhoFundo};"><tr><td style="padding:22px 26px;">
    <span style="color:${cores.cabecalhoTexto};font-size:19px;font-weight:700;">${escapeHtml(titulo)}</span><br>
    <span style="color:#c7c7c7;font-size:12px;">Gerado em ${dataFormatada} — ${resultado.total} carga(s)</span>
  </td></tr></table>`;
}

const NOMES_GRUPO = { pendencia: 'Pendências', faturada: 'Faturadas', transito: 'Em Trânsito' };
const NOME_RELATORIO_COMPLETO = 'Status Diário de Embarques';

// valores de uma carga pro template. O que o usuario editou na tabela vence o
// dado cru do Ravex; as colunas da planilha tambem viram variavel ({{Container}})
function variaveisDaCarga(r, colunas) {
  const match = r._ravexCompleto || {};
  const editado = new Map(Object.entries(r).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [chave(k), v]));
  const pega = (nomes, reserva) => nomes.map((n) => editado.get(chave(n))).find((v) => v !== undefined && v !== '') || reserva || '';
  return {
    ...Object.fromEntries(colunas.map((c) => [c, r[c]])),
    spe: r._spe || pega(['SPE']),
    placa: pega(['Placa'], [match.placa, match.carreta].filter(Boolean).join(' / ')),
    status: r._status,
    motorista: pega(['Motorista'], match.motorista),
    origem: pega(['Origem'], match.origem),
    destino: pega(['Destino'], match.destino),
    posicao: pega(['Posição atual'], match.posicaoAtual),
    km: pega(['KM restante']),
    atraso: pega(['Atraso']),
    previsao: pega(['Previsão de chegada'], match.previsaoChegada),
    transportadora: pega(['Transportadora', 'Transportador'], match.transportadora),
    alerta: [r._alerta, r._espelhamentoAlerta, r._placaAlerta].filter(Boolean).join(' '),
  };
}

/**
 * Monta { assunto, html } com o template e as colunas da tela de Configuracoes.
 * template (opcional) = { assunto, corpo } ainda nao salvo, usado na previa.
 * opcoes.mensagem e o texto livre digitado na hora do envio.
 */
function montarEmail(resultadoBruto, { grupo, mensagem, template } = {}) {
  const resultado = aplicarColunas(resultadoBruto);
  const { assunto: assuntoTpl, corpo: corpoTpl } = { ...lerConfig().email, ...template };
  const cores = paletaCores(readConfig());
  const agora = new Date();
  const porGrupo = (g) => resultado.resultados.filter((r) => r._grupo === g).length;

  const dados = {
    gerais: {
      relatorio: NOMES_GRUPO[grupo] || NOME_RELATORIO_COMPLETO,
      data: agora.toLocaleDateString('pt-BR'),
      hora: agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
      total: resultado.total,
      encontrados: resultado.encontrados,
      naoEncontrados: resultado.naoEncontrados,
      pendencias: porGrupo('pendencia'),
      faturadas: porGrupo('faturada'),
      emTransito: porGrupo('transito'),
      mensagem: mensagem || '',
    },
    cargas: resultado.resultados.map((r) => variaveisDaCarga(r, resultado.colunas)),
  };
  const assunto = renderAssunto(assuntoTpl, dados);
  dados.blocos = {
    cabecalho: blocoCabecalho(resultado, cores, assunto),
    resumo: blocoResumo(resultado, cores),
    tabela: blocoTabela(resultado, cores),
  };

  // digitou uma mensagem mas o template nao tem {{mensagem}}: ela entra no
  // comeco, em vez de sumir sem aviso
  const temMensagem = /\{\{\s*mensagem\s*\}\}/i.test(corpoTpl);
  const corpo = mensagem && !temMensagem ? `{{mensagem}}\n\n${corpoTpl}` : corpoTpl;
  return { assunto, html: renderCorpo(corpo, dados) };
}

// gera uma planilha Excel formatada (cabecalho destacado, linhas zebradas,
// status colorido verde/amarelo/vermelho) com o resultado da verificacao - e
// o que vai anexado no e-mail no lugar da planilha original
async function gerarPlanilhaBonita(resultadoBruto) {
  const resultado = aplicarColunas(resultadoBruto);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Painel Cesar Augusto';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('Status Diário');

  const headers = [...resultado.colunas, ...(resultado.mostrarStatus ? ['Status'] : [])];
  const cores = paletaCores(readConfig());
  const CORES = {
    good: { fill: hexParaArgb(hexParaSuave(cores.good)), font: hexParaArgb(cores.good) },
    warning: { fill: hexParaArgb(hexParaSuave(cores.warning)), font: hexParaArgb(cores.warning) },
    critical: { fill: hexParaArgb(hexParaSuave(cores.critical)), font: hexParaArgb(cores.critical) },
  };

  // SEM linhas de titulo mescladas no topo de proposito: celula mesclada
  // atravessando todas as colunas cola tosco/quebrado quando o usuario
  // seleciona a planilha inteira e cola direto no corpo de um e-mail
  // (pedido explicito do usuario). O cabecalho da tabela ja fica na linha 1.
  const headerRow = sheet.getRow(1);
  headerRow.values = headers;
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: hexParaArgb(cores.cabecalhoTexto) }, size: 11 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: hexParaArgb(cores.cabecalhoFundo) } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  resultado.resultados.forEach((r, i) => {
    const row = sheet.getRow(i + 2);
    row.values = [...resultado.colunas.map((c) => r[c] || ''), ...(resultado.mostrarStatus ? [r._status || ''] : [])];
    row.height = 20;
    const zebra = i % 2 === 1 ? 'FFF5F5F5' : 'FFFFFFFF';
    row.eachCell((cell, colNumber) => {
      cell.alignment = { vertical: 'middle' };
      cell.border = { bottom: { style: 'thin', color: { argb: 'FFE5E5E5' } } };
      if (!resultado.mostrarStatus || colNumber !== headers.length) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebra } };
      }
    });
    if (resultado.mostrarStatus) {
      const cor = CORES[r._statusClasse] || CORES.warning;
      const statusCell = row.getCell(headers.length);
      statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cor.fill } };
      statusCell.font = { bold: true, color: { argb: cor.font } };
    }
  });

  // rodape SEM mesclar (mesmo motivo do titulo) - so 1 celula, nunca fica
  // esquisito ao colar, e fica bem abaixo dos dados (fora do que normalmente
  // se seleciona pra copiar so a tabela)
  const linhaRodape = resultado.resultados.length + 3;
  const rodape = sheet.getCell(linhaRodape, 1);
  rodape.value = `Gerado em ${new Date(resultado.geradoEm).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })} pelo Painel Cesar Augusto (sistema de monitoramento de cargas).`;
  rodape.font = { italic: true, size: 9, color: { argb: 'FFAAAAAA' } };

  headers.forEach((h, idx) => { sheet.getColumn(idx + 1).width = Math.min(Math.max(h.length + 6, 12), 34); });
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  // sem autoFilter de proposito - pedido do usuario pra dar pra selecionar e
  // colar a tabela inteira num e-mail sem as setinhas de filtro sobrando

  fs.mkdirSync(STATUS_DIARIO_DIR, { recursive: true });
  const outputPath = path.join(STATUS_DIARIO_DIR, `status-diario_${resultado.geradoEm.slice(0, 10)}.xlsx`);
  await workbook.xlsx.writeFile(outputPath);
  return outputPath;
}

// PDF bonito das cargas do relatorio atual, usando o Chromium do Playwright
// que ja vem instalado no projeto (mesmo usado na automacao do Ravex)
async function gerarPdf(resultadoBruto) {
  const resultado = aplicarColunas(resultadoBruto);
  const { chromium } = require('playwright');
  const headers = [...resultado.colunas, ...(resultado.mostrarStatus ? ['Status'] : [])];
  const cores = paletaCores(readConfig());
  const CORES_CSS = { good: 'good', warning: 'warn', critical: 'bad' };

  const linhasHtml = resultado.resultados.map((r) => {
    const celulas = resultado.colunas.map((c) => `<td>${escapeHtml(r[c])}</td>`).join('');
    const classe = CORES_CSS[r._statusClasse] || 'warn';
    return `<tr>${celulas}${resultado.mostrarStatus ? `<td class="status ${classe}">${escapeHtml(r._status)}</td>` : ''}</tr>`;
  }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body { font-family: 'Segoe UI', Arial, Helvetica, sans-serif; color: #1a1a1a; padding: 28px; }
    .cabecalho { background: ${cores.cabecalhoFundo}; padding: 18px 22px; border-radius: 8px 8px 0 0; }
    h1 { font-size: 19px; color: ${cores.cabecalhoTexto}; margin: 0; }
    .sub { font-size: 12px; color: #cfcfcf; margin-top: 4px; }
    .corpo { border: 1px solid #ececec; border-top: none; padding: 18px 22px 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
    th { background: ${cores.cabecalhoFundo}; color: ${cores.cabecalhoTexto}; padding: 9px 7px; text-align: left; }
    td { padding: 7px; border-bottom: 1px solid #ececec; }
    tr:nth-child(even) td { background: #f7f7f9; }
    td.status.good { background: ${hexParaSuave(cores.good)}; color: ${cores.good}; font-weight: bold; }
    td.status.warn { background: ${hexParaSuave(cores.warning)}; color: ${cores.warning}; font-weight: bold; }
    td.status.bad { background: ${hexParaSuave(cores.critical)}; color: ${cores.critical}; font-weight: bold; }
    .rodape { border: 1px solid #ececec; border-top: none; border-radius: 0 0 8px 8px; padding: 12px 22px; font-size: 10px; color: #999; }
  </style></head><body>
    <div class="cabecalho">
      <h1>📋 Status Diário de Embarques</h1>
      <div class="sub">Gerado em ${new Date(resultado.geradoEm).toLocaleString('pt-BR')} — ${resultado.total} carga(s), ${resultado.encontrados} localizada(s) no Ravex, ${resultado.naoEncontrados} não encontrada(s)</div>
    </div>
    <div class="corpo">
      <table><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
      <tbody>${linhasHtml}</tbody></table>
    </div>
    <div class="rodape">Gerado automaticamente pelo Painel Cesar Augusto (sistema de monitoramento de cargas).</div>
  </body></html>`;

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    fs.mkdirSync(STATUS_DIARIO_DIR, { recursive: true });
    const outputPath = path.join(STATUS_DIARIO_DIR, `status-diario_${resultado.geradoEm.slice(0, 10)}.pdf`);
    await page.pdf({
      path: outputPath, format: 'A4', landscape: true, printBackground: true,
      margin: { top: '14mm', bottom: '14mm', left: '10mm', right: '10mm' },
    });
    return outputPath;
  } finally {
    await browser.close();
  }
}

function ranAutoSendToday() {
  const cfg = readConfig();
  return Boolean(cfg && cfg.lastAutoSendDate === hojeLocal());
}

/**
 * Roda uma vez por minuto (chamado pelo server/index.js). Se o envio
 * automatico estiver ligado, a hora configurada ja passou, e ainda nao
 * mandou hoje, recalcula o status (dado fresco, sempre modo planilha) e
 * manda de verdade - sem abrir janela, sem precisar de clique.
 */
async function verificarEnvioAutomatico() {
  const cfg = readConfig();
  const { destinatarios } = lerConfig().email;
  if (!cfg || !cfg.envioAutomatico || !destinatarios) return;
  if (!jaPassouDoHorario(cfg.horaEnvio)) return;
  if (ranAutoSendToday()) return;

  const resultado = await rodar();
  if (!resultado.ok) return;

  // marca a data antes de disparar, pra nunca mandar duas vezes no mesmo dia
  // mesmo se o envio demorar e outra checagem (do minuto seguinte) rodar junto
  const atual = readConfig();
  atual.lastAutoSendDate = hojeLocal();
  writeConfig(atual);

  const anexos = [];
  if (cfg.anexarExcel !== false) anexos.push(await gerarPlanilhaBonita(resultado));
  if (cfg.anexarPdf) anexos.push(await gerarPdf(resultado));

  const { assunto, html } = montarEmail(resultado);
  const envio = await enviar({ para: destinatarios, assunto, html, anexos, automatico: true });
  activityLog.add({
    tipo: 'status-diario',
    titulo: envio.ok ? 'E-mail automático de status diário enviado' : 'Falha ao enviar e-mail automático',
    detalhe: envio.ok ? `Enviado para: ${destinatarios}` : envio.error,
    ok: envio.ok,
  });
}

module.exports = {
  STATUS_DIARIO_DIR,
  readConfig,
  writeConfig,
  preview,
  rodar,
  lookupSpeManual,
  salvarEdicao,
  reverificarLinha,
  filtrarPorGrupo,
  filtrarPorSpes,
  getStatus,
  ranAlreadyToday,
  montarEmail,
  NOMES_GRUPO,
  gerarPlanilhaBonita,
  gerarPdf,
  verificarEnvioAutomatico,
};
