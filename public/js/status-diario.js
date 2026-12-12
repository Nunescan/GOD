startClock(document.getElementById('clock'), document.getElementById('dateLabel'));

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- abas ----------
function ativarTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.tab-panel').forEach((p) => { p.style.display = p.id === tabId ? 'block' : 'none'; });
}
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => ativarTab(btn.dataset.tab));
});

// ---------- pasta sugerida ----------
async function carregarPasta() {
  const data = await fetchJSON('/api/status-diario/pasta').catch(() => null);
  if (data) document.getElementById('pastaSugerida').value = data.pasta;
}

document.getElementById('abrirPastaBtn').addEventListener('click', async () => {
  await fetchJSON('/api/status-diario/abrir-pasta', { method: 'POST' }).catch((err) => alert(`Erro: ${err.message}`));
});

// ---------- garante que o monitoramento do Ravex esta fresco antes de processar a planilha ----------
const MONITORAMENTO_FRESCO_MINUTOS = 10;

async function monitoramentoEstaFresco() {
  const data = await fetchJSON('/api/data').catch(() => null);
  if (!data || !data.updatedAt) return false;
  const idadeMin = (Date.now() - new Date(data.updatedAt).getTime()) / 60000;
  return idadeMin < MONITORAMENTO_FRESCO_MINUTOS;
}

function esperarAutomacaoTerminar() {
  return new Promise((resolve) => {
    const poll = setInterval(async () => {
      const state = await fetchJSON('/api/automation/status').catch(() => null);
      if (!state || state.running) return;
      clearInterval(poll);
      resolve(state);
    }, 2000);
  });
}

// se o ultimo monitoramento tem mais de 10 minutos (ou nunca rodou), atualiza
// primeiro - so depois disso a planilha e processada, garantindo que o
// cruzamento com o Ravex usa dado fresco
async function garantirMonitoramentoFresco(msgEl) {
  const fresco = await monitoramentoEstaFresco();
  if (fresco) return;
  if (msgEl) msgEl.textContent = `Monitoramento com mais de ${MONITORAMENTO_FRESCO_MINUTOS} min (ou nunca rodou) - atualizando antes de processar...`;
  await fetchJSON('/api/automation/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }).catch(() => {});
  await esperarAutomacaoTerminar();
  if (msgEl) msgEl.textContent = 'Monitoramento atualizado - processando a planilha...';
}

// ---------- planilha, coluna da SPE, colunas do relatorio, filtros ----------
const filePathInput = document.getElementById('filePathInput');
const abaCard = document.getElementById('abaCard');
const sheetNameSelect = document.getElementById('sheetNameSelect');
const colunasCard = document.getElementById('colunasCard');
const speColumnSelect = document.getElementById('speColumnSelect');
const colunasCheckboxes = document.getElementById('colunasCheckboxes');
const filtrosList = document.getElementById('filtrosList');
const configMsg = document.getElementById('configMsg');

let headersAtuais = [];
let filtroIdCounter = 0;

const TIPOS_FILTRO = [
  ['igual', 'texto é igual a'],
  ['diferente', 'texto é diferente de'],
  ['contem', 'texto contém'],
  ['nao_contem', 'texto não contém'],
  ['vazio', 'está vazio'],
  ['nao_vazio', 'não está vazio'],
  ['data_hoje', 'data = hoje'],
  ['data_igual', 'data = uma data específica'],
  ['data_a_partir_de', 'data a partir de (inclusive)'],
  ['data_ate', 'data até (inclusive)'],
  ['data_entre', 'data entre duas datas'],
];

function tipoDaEntrada(tipo) {
  if (tipo === 'data_hoje' || tipo === 'vazio' || tipo === 'nao_vazio') return 'nenhuma';
  if (tipo === 'data_igual' || tipo === 'data_a_partir_de' || tipo === 'data_ate') return 'data';
  if (tipo === 'data_entre') return 'data_intervalo';
  return 'texto';
}

// "23/07/2026" <-> "2026-07-23" (formato que o <input type="date"> usa)
function dmyParaIso(dmy) {
  const m = String(dmy || '').match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}
function isoParaDmy(iso) {
  const m = String(iso || '').match(/(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

function valorFieldHtml(tipo, valor) {
  const entrada = tipoDaEntrada(tipo);
  if (entrada === 'nenhuma') return '';
  if (entrada === 'data') {
    return `<div class="field filtro-valor-field"><label>Data</label><input type="date" class="filtro-valor" value="${escapeHtml(dmyParaIso(valor))}"></div>`;
  }
  if (entrada === 'data_intervalo') {
    const [de, ate] = String(valor || '').split(';');
    return `
      <div class="field filtro-valor-field"><label>De</label><input type="date" class="filtro-valor-de" value="${escapeHtml(dmyParaIso(de))}"></div>
      <div class="field filtro-valor-field"><label>Até</label><input type="date" class="filtro-valor-ate" value="${escapeHtml(dmyParaIso(ate))}"></div>
    `;
  }
  return `<div class="field filtro-valor-field"><label>Valor</label><input type="text" class="filtro-valor" value="${escapeHtml(valor || '')}"></div>`;
}

function renderFiltroRow(filtro) {
  const div = document.createElement('div');
  div.className = 'filtro-row';
  div.innerHTML = `
    <div class="field">
      <label>Coluna</label>
      <select class="filtro-coluna">${headersAtuais.map((h) => `<option value="${escapeHtml(h)}" ${h === filtro.coluna ? 'selected' : ''}>${escapeHtml(h)}</option>`).join('')}</select>
    </div>
    <div class="field">
      <label>Condição</label>
      <select class="filtro-tipo">${TIPOS_FILTRO.map(([v, l]) => `<option value="${v}" ${v === filtro.tipo ? 'selected' : ''}>${l}</option>`).join('')}</select>
    </div>
    <div class="filtro-valor-wrap">${valorFieldHtml(filtro.tipo, filtro.valor)}</div>
    <button type="button" class="btn secondary remove-filtro-btn" style="height:44px;">🗑️</button>
  `;
  div.querySelector('.filtro-tipo').addEventListener('change', (e) => {
    div.querySelector('.filtro-valor-wrap').innerHTML = valorFieldHtml(e.target.value, '');
  });
  div.querySelector('.remove-filtro-btn').addEventListener('click', () => div.remove());
  filtrosList.appendChild(div);
}

document.getElementById('addFiltroBtn').addEventListener('click', () => {
  renderFiltroRow({ coluna: headersAtuais[0] || '', tipo: 'igual', valor: '' });
});

function lerFiltrosDoDom() {
  return Array.from(filtrosList.querySelectorAll('.filtro-row')).map((div) => {
    const tipo = div.querySelector('.filtro-tipo').value;
    const coluna = div.querySelector('.filtro-coluna').value;
    const entrada = tipoDaEntrada(tipo);
    let valor = '';
    if (entrada === 'data') {
      valor = isoParaDmy(div.querySelector('.filtro-valor').value);
    } else if (entrada === 'data_intervalo') {
      const de = isoParaDmy(div.querySelector('.filtro-valor-de').value);
      const ate = isoParaDmy(div.querySelector('.filtro-valor-ate').value);
      valor = `${de};${ate}`;
    } else if (entrada === 'texto') {
      valor = div.querySelector('.filtro-valor').value;
    }
    return { coluna, tipo, valor };
  });
}

function montarTelaColunas(headers, speColunaAtual, colunasSelecionadas, filtrosAtuais) {
  headersAtuais = headers;
  colunasCard.style.display = 'block';

  speColumnSelect.innerHTML = headers.map((h) => `<option value="${escapeHtml(h)}" ${h === speColunaAtual ? 'selected' : ''}>${escapeHtml(h)}</option>`).join('');

  const selecionadas = colunasSelecionadas || [];
  colunasCheckboxes.innerHTML = headers.map((h) => `
    <label class="coluna-checkbox">
      <input type="checkbox" value="${escapeHtml(h)}" ${selecionadas.includes(h) ? 'checked' : ''}>
      ${escapeHtml(h)}
    </label>
  `).join('');

  filtrosList.innerHTML = '';
  (filtrosAtuais || []).forEach((f) => renderFiltroRow(f));
}

// centraliza a chamada de preview (usada ao escolher arquivo, ao trocar de
// aba da planilha, e ao recarregar a config salva) - sempre atualiza o
// dropdown de abas e o restante da tela de colunas/filtros
async function carregarPreview(filePath, sheetName, colunasSalvas, filtrosSalvos, speColunaSalva) {
  const msg = document.getElementById('pickFileMsg');
  const data = await fetchJSON('/api/status-diario/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: filePath, sheetName }),
  });

  if (data.sheetNames && data.sheetNames.length > 1) {
    abaCard.style.display = 'block';
    sheetNameSelect.innerHTML = data.sheetNames.map((s) => `<option value="${escapeHtml(s)}" ${s === data.sheetName ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('');
  } else {
    abaCard.style.display = 'none';
  }

  montarTelaColunas(
    data.headers,
    speColunaSalva || data.speColumnSugerida,
    colunasSalvas || data.colunasSugeridas,
    filtrosSalvos || data.filtrosSugeridos
  );
  msg.textContent = `${data.total} linha(s) na planilha${data.sheetNames && data.sheetNames.length > 1 ? ` (aba "${data.sheetName}")` : ''}. Confira a coluna da SPE, as colunas e os filtros abaixo.`;
  return data;
}

sheetNameSelect.addEventListener('change', async () => {
  try {
    await carregarPreview(filePathInput.value, sheetNameSelect.value);
  } catch (err) {
    document.getElementById('pickFileMsg').textContent = `Erro ao ler essa aba: ${err.message}`;
  }
});

document.getElementById('pickFileBtn').addEventListener('click', async () => {
  const msg = document.getElementById('pickFileMsg');
  msg.textContent = 'Abrindo janela de seleção... (pode aparecer atrás, veja a barra de tarefas)';
  const picked = await fetchJSON('/api/status-diario/pick-file', { method: 'POST' }).catch((err) => {
    msg.textContent = `Erro: ${err.message}`;
    return null;
  });
  if (!picked || !picked.path) {
    msg.textContent = '';
    return;
  }
  filePathInput.value = picked.path;
  try {
    await carregarPreview(picked.path);
  } catch (err) {
    msg.textContent = `Erro ao ler planilha: ${err.message}`;
  }
});

// rele o arquivo que ja esta em filePathInput, sem abrir o seletor nativo -
// pra quando a planilha foi atualizada no mesmo caminho e so precisa reler
document.getElementById('reprocessarPlanilhaBtn').addEventListener('click', async () => {
  const msg = document.getElementById('pickFileMsg');
  if (!filePathInput.value) {
    msg.textContent = 'Nenhuma planilha escolhida ainda - use "Escolher planilha" primeiro.';
    return;
  }
  msg.textContent = 'Relendo a planilha...';
  try {
    await carregarPreview(filePathInput.value);
    msg.textContent = 'Planilha relida com sucesso.';
  } catch (err) {
    msg.textContent = `Erro ao ler planilha: ${err.message}`;
  }
});

document.getElementById('salvarConfigBtn').addEventListener('click', async () => {
  const colunas = Array.from(colunasCheckboxes.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value);
  const filtros = lerFiltrosDoDom();
  try {
    await fetchJSON('/api/status-diario/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: filePathInput.value,
        sheetName: abaCard.style.display !== 'none' ? sheetNameSelect.value : null,
        speColumn: speColumnSelect.value,
        colunas,
        filtros,
      }),
    });
    configMsg.textContent = 'Configuração salva! A verificação de amanhã já vai usar essa planilha.';
  } catch (err) {
    configMsg.textContent = `Erro: ${err.message}`;
  }
});

// ---------- relatorio (tabela editavel) ----------
let ultimoResultado = null;

// edicoes feitas direto nas celulas (contenteditable) so viram persistentes
// quando o usuario clica "Salvar edicoes" - esse flag avisa antes de sair da
// pagina (trocar de aba do menu, fechar) se ainda tem algo nao salvo, pra
// nunca perder o que foi digitado sem querer
let houveEdicaoNaoSalva = false;
document.addEventListener('input', (e) => {
  if (e.target.matches('td[contenteditable]')) houveEdicaoNaoSalva = true;
});
window.addEventListener('beforeunload', (e) => {
  if (!houveEdicaoNaoSalva) return;
  e.preventDefault();
  e.returnValue = '';
});

const CAMPOS_RAVEX_COMPLETO = [
  ['origem', 'Origem'], ['destino', 'Destino'], ['posicaoAtual', 'Posição atual'], ['dataPosicao', 'Data da posição'],
  ['status', 'Status'], ['placa', 'Placa (cavalo)'], ['carreta', 'Carreta'], ['motorista', 'Motorista'],
  ['transportadora', 'Transportadora'], ['velocidade', 'Velocidade (km/h)'], ['kmRestante', 'KM restante (Ravex)'],
  ['previsaoChegada', 'Previsão chegada'], ['dataSaida', 'Data saída'],
];

function renderRavexCompleto(match) {
  if (!match) return '<div class="hint">Sem dados do Ravex pra essa SPE ainda.</div>';
  const campos = CAMPOS_RAVEX_COMPLETO.map(([k, label]) => [label, match[k]]).filter(([, v]) => v !== '' && v !== undefined && v !== null);
  return `
    <div class="ravex-completo">
      <b>Dados completos do Ravex:</b>
      <div class="ravex-completo-grid">
        ${campos.map(([k, v]) => `<div><span class="k">${escapeHtml(k)}:</span> ${escapeHtml(v)}</div>`).join('')}
      </div>
    </div>
  `;
}

function renderFormularioAlocar(idx, spe) {
  return `
    <div class="alocar-form" data-alocar-idx="${idx}">
      <div class="section-title" style="font-size:13px;">🚚 Alocar SPE ${escapeHtml(spe)} no Ravex</div>
      <p class="hint">Abre o Ravex numa janela visível e faz a alocação sozinho - acompanhe até o fim.</p>
      <div class="field-row">
        <div class="field"><label>Placa do cavalo</label><input type="text" class="alocar-cavalo" placeholder="Ex: ABC1234"></div>
        <div class="field"><label>Placa da carreta</label><input type="text" class="alocar-carreta" placeholder="Ex: DEF5678"></div>
        <div class="field"><label>CPF do motorista (só números)</label><input type="text" class="alocar-cpf" placeholder="00000000000" maxlength="14"></div>
      </div>
      <div class="form-actions">
        <button type="button" class="btn alocar-btn" data-spe="${escapeHtml(spe)}">🚚 Alocar no Ravex</button>
        <span class="hint alocar-msg"></span>
      </div>
    </div>
  `;
}

// linhaDetalhe mostra o motivo de cada alerta (aguardando alocação/nao
// encontrada) separado do alerta de espelhamento (sem sinal/desatualizada) e
// do alerta de placa divergente - os 3 podem aparecer juntos numa mesma linha
function renderAlertas(r) {
  const partes = [];
  if (r._alerta) partes.push(`<div class="alerta-linha">⚠️ ${escapeHtml(r._alerta)}</div>`);
  if (r._espelhamentoAlerta) partes.push(`<div class="alerta-linha">📡 ${escapeHtml(r._espelhamentoAlerta)}</div>`);
  if (r._placaAlerta) partes.push(`<div class="alerta-linha">🚚 ${escapeHtml(r._placaAlerta)}</div>`);
  return partes.join('');
}

// renderiza um dos 3 relatorios (pendencia/faturada/transito) numa tabela -
// "idx" em cada linha e sempre a posicao ORIGINAL em ultimoResultado.resultados
// (nao a posicao dentro do grupo), pra edicao/exclusao continuarem batendo certo
function renderGrupoTabela(prefixo, colunas, itens) {
  const head = document.getElementById(`head${prefixo}`);
  const body = document.getElementById(`body${prefixo}`);
  const card = document.getElementById(`grupo${prefixo}Card`);

  if (itens.length === 0) {
    card.style.display = 'none';
    return;
  }
  card.style.display = 'block';

  head.innerHTML = colunas.map((c) => `<th>${escapeHtml(c)}</th>`).join('') + '<th>Status (Ravex)</th><th></th><th></th>';

  body.innerHTML = itens.map(({ r, idx }) => {
    const podeAlocar = r._encontrado && r._alerta && /aguardando aloca/i.test(r._alerta);
    const temDetalhe = renderAlertas(r) || r._ravexCompleto || podeAlocar;
    const linhaPrincipal = `
      <tr data-idx="${idx}">
        ${colunas.map((c) => `<td contenteditable="true" data-col="${encodeURIComponent(c)}">${escapeHtml(r[c])}</td>`).join('')}
        <td contenteditable="true" data-col="_status" class="status-cell ${r._statusClasse || 'warning'}">${escapeHtml(r._status)}</td>
        <td><button type="button" class="btn secondary toggle-detalhe-btn" data-idx="${idx}" style="padding:4px 10px;font-size:12px;white-space:nowrap;">${temDetalhe ? 'Detalhes ▴' : 'Ver ▴'}</button></td>
        <td><button type="button" class="btn secondary delete-linha-btn" data-idx="${idx}" style="padding:4px 10px;font-size:12px;" title="Remover esta linha">🗑️</button></td>
      </tr>`;
    // os detalhes ja comecam abertos (o usuario nao quer precisar clicar pra
    // ver alertas/acoes de cada linha) - o botao continua alternando, pra
    // quem quiser recolher uma linha especifica
    const linhaDetalhe = `
      <tr class="linha-detalhe" data-detalhe-idx="${idx}" style="display:table-row;">
        <td colspan="${colunas.length + 3}">
          <div class="detalhe-painel">
            ${renderAlertas(r)}
            ${renderRavexCompleto(r._ravexCompleto)}
            <div class="form-actions" style="margin-top:8px;">
              <button type="button" class="btn secondary reverificar-btn" data-idx="${idx}">🔄 Verificar novamente no Ravex</button>
              <span class="hint reverificar-msg"></span>
            </div>
            ${podeAlocar ? renderFormularioAlocar(idx, r._spe || r.SPE || '') : ''}
          </div>
        </td>
      </tr>`;
    return linhaPrincipal + linhaDetalhe;
  }).join('');

  body.querySelectorAll('.toggle-detalhe-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const row = body.querySelector(`tr[data-detalhe-idx="${btn.dataset.idx}"]`);
      const abrindo = row.style.display === 'none';
      row.style.display = abrindo ? 'table-row' : 'none';
      btn.textContent = btn.textContent.replace(abrindo ? '▾' : '▴', abrindo ? '▴' : '▾');
    });
  });

  body.querySelectorAll('.delete-linha-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.idx, 10);
      if (!confirm(`Remover a linha da SPE ${ultimoResultado.resultados[idx]._spe || ultimoResultado.resultados[idx].SPE || ''}?`)) return;
      const novosResultados = ultimoResultado.resultados.filter((_, i) => i !== idx);
      try {
        const data = await fetchJSON('/api/status-diario/resultado', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resultados: novosResultados }),
        });
        renderResultado(data.resultado);
      } catch (err) {
        alert(`Erro ao remover: ${err.message}`);
      }
    });
  });

  body.querySelectorAll('.reverificar-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = parseInt(btn.dataset.idx, 10);
      const msg = btn.parentElement.querySelector('.reverificar-msg');
      // le os valores ATUAIS da linha (inclusive o que foi editado na tela
      // mas ainda nao salvo), pra reverificar exatamente o que esta visivel
      const tr = document.querySelector(`tr[data-idx="${idx}"]`);
      const entradaAtual = { ...ultimoResultado.resultados[idx] };
      if (tr) {
        tr.querySelectorAll('td[data-col]').forEach((td) => {
          const col = decodeURIComponent(td.dataset.col);
          if (col !== '_status') entradaAtual[col] = td.textContent.trim();
        });
      }
      btn.disabled = true;
      msg.textContent = 'Verificando no Ravex...';
      try {
        const data = await fetchJSON('/api/status-diario/reverificar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entry: entradaAtual }),
        });
        renderResultado(data.resultado);
      } catch (err) {
        msg.textContent = `Erro: ${err.message}`;
        btn.disabled = false;
      }
    });
  });

  wireAlocarButtons(body);
}

function renderResultado(resultado) {
  ultimoResultado = resultado;
  houveEdicaoNaoSalva = false;

  const temAlgo = resultado.resultados.length > 0;
  document.getElementById('resumoCard').style.display = temAlgo ? 'block' : 'none';
  document.getElementById('envioCompletoCard').style.display = temAlgo ? 'block' : 'none';
  document.getElementById('resultVazioCard').style.display = temAlgo ? 'none' : 'block';

  document.getElementById('kpis').innerHTML = `
    <div class="kpi-tile"><div class="value">${resultado.total}</div><div class="label">📋 Total no relatório</div></div>
    <div class="kpi-tile critical"><div class="value">${resultado.pendencias || 0}</div><div class="label">⚠️ Pendências</div></div>
    <div class="kpi-tile good"><div class="value">${resultado.faturadas || 0}</div><div class="label">🧾 Faturadas</div></div>
    <div class="kpi-tile"><div class="value">${resultado.emTransito || 0}</div><div class="label">🚚 Em trânsito</div></div>
  `;

  const comIdx = resultado.resultados.map((r, idx) => ({ r, idx }));
  renderGrupoTabela('Pendencia', resultado.colunas, comIdx.filter(({ r }) => r._grupo === 'pendencia'));
  renderGrupoTabela('Faturada', resultado.colunas, comIdx.filter(({ r }) => r._grupo === 'faturada'));
  renderGrupoTabela('Transito', resultado.colunas, comIdx.filter(({ r }) => r._grupo === 'transito'));

  // reaplica os filtros de busca que ja estavam digitados (renderGrupoTabela
  // recria as linhas do zero, entao sem isso o filtro "esquecia" apos rodar
  // de novo, editar ou reverificar uma linha)
  document.querySelectorAll('.tabela-filtro').forEach((input) => {
    if (input.value) aplicarFiltroTabela(input.dataset.prefixo, input.value);
  });
}

document.getElementById('salvarEdicaoBtn').addEventListener('click', async () => {
  const msg = document.getElementById('edicaoMsg');
  if (!ultimoResultado) {
    msg.textContent = 'Nada pra salvar ainda.';
    return;
  }
  // as 3 tabelas (Pendencias/Faturadas/Transito) juntas cobrem todas as
  // linhas - cada <tr> guarda a posicao ORIGINAL em ultimoResultado.resultados
  const rows = document.querySelectorAll('#bodyPendencia tr[data-idx], #bodyFaturada tr[data-idx], #bodyTransito tr[data-idx]');
  const porIdx = new Map();
  rows.forEach((tr) => {
    const idx = parseInt(tr.dataset.idx, 10);
    const original = ultimoResultado.resultados[idx];
    const entry = {
      _encontrado: original._encontrado,
      _statusClasse: original._statusClasse,
      _alerta: original._alerta,
      _espelhamentoAlerta: original._espelhamentoAlerta,
      _placaAlerta: original._placaAlerta,
      _grupo: original._grupo,
      _spe: original._spe,
      _ravexCompleto: original._ravexCompleto,
    };
    tr.querySelectorAll('td[data-col]').forEach((td) => {
      const col = decodeURIComponent(td.dataset.col);
      if (col === '_status') entry._status = td.textContent.trim();
      else entry[col] = td.textContent.trim();
    });
    porIdx.set(idx, entry);
  });
  const resultados = [...porIdx.keys()].sort((a, b) => a - b).map((idx) => porIdx.get(idx));
  try {
    const data = await fetchJSON('/api/status-diario/resultado', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resultados }),
    });
    ultimoResultado = data.resultado;
    houveEdicaoNaoSalva = false;
    msg.textContent = 'Edições salvas!';
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
  }
});

// ---------- alocar SPE no Ravex ----------
function wireAlocarButtons(root) {
  (root || document).querySelectorAll('.alocar-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const wrap = btn.closest('.alocar-form');
      const spe = btn.dataset.spe;
      const placaCavalo = wrap.querySelector('.alocar-cavalo').value.trim();
      const placaCarreta = wrap.querySelector('.alocar-carreta').value.trim();
      const cpfMotorista = wrap.querySelector('.alocar-cpf').value.replace(/\D/g, '');
      const msg = wrap.querySelector('.alocar-msg');
      if (!placaCavalo || !placaCarreta || !cpfMotorista) {
        msg.textContent = 'Preencha placa do cavalo, da carreta e o CPF do motorista.';
        return;
      }
      btn.disabled = true;
      msg.textContent = 'Abrindo o Ravex numa janela visível - acompanhe...';
      try {
        await fetchJSON('/api/status-diario/alocar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ spe, placaCavalo, placaCarreta, cpfMotorista }),
        });
        pollAlocacao(msg, btn);
      } catch (err) {
        msg.textContent = `Erro: ${err.message}`;
        btn.disabled = false;
      }
    });
  });
}

function pollAlocacao(msg, btn) {
  const poll = setInterval(async () => {
    const status = await fetchJSON('/api/status-diario/alocar/status').catch(() => null);
    if (!status) return;
    const ultimaLinha = (status.log || [])[status.log.length - 1];
    if (ultimaLinha) msg.textContent = ultimaLinha.message;
    if (!status.running) {
      clearInterval(poll);
      btn.disabled = false;
      if (status.lastResult && status.lastResult.ok) {
        if (status.lastResult.aviso) {
          msg.textContent = `⚠️ O Ravex avisou: ${status.lastResult.aviso}`;
        } else {
          msg.textContent = '✅ Alocado! Baixando o monitoramento de novo pra conferir...';
          await refazerMonitoramento(msg);
        }
      } else {
        msg.textContent = `⛔ Falhou: ${status.lastResult ? status.lastResult.error : 'erro desconhecido'}`;
      }
    }
  }, 1500);
}

async function refazerMonitoramento(msg) {
  try {
    await fetchJSON('/api/automation/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const poll = setInterval(async () => {
      const state = await fetchJSON('/api/automation/status').catch(() => null);
      if (!state || state.running) return;
      clearInterval(poll);
      msg.textContent = (state.lastResult && state.lastResult.ok)
        ? '✅ Monitoramento atualizado - rode a verificação de novo (aba Relatório) pra ver o status atualizado dessa SPE.'
        : `Monitoramento não atualizou: ${state.lastResult ? state.lastResult.error : 'erro desconhecido'}`;
    }, 2000);
  } catch (err) {
    msg.textContent += ` (não consegui atualizar o monitoramento automaticamente: ${err.message})`;
  }
}

// ---------- filtro/busca client-side nas 3 tabelas de relatorio ----------
// os inputs .tabela-filtro sao HTML estatico (nao recriados a cada
// renderGrupoTabela), entao ficam ligados uma vez so aqui.
function aplicarFiltroTabela(prefixo, termo) {
  const body = document.getElementById(`body${prefixo}`);
  if (!body) return;
  const contador = document.querySelector(`.filtro-contador[data-prefixo="${prefixo}"]`);
  const t = termo.trim().toLowerCase();
  const linhas = Array.from(body.querySelectorAll('tr[data-idx]'));
  let visiveis = 0;
  linhas.forEach((tr) => {
    const bate = !t || tr.textContent.toLowerCase().includes(t);
    tr.style.display = bate ? '' : 'none';
    if (bate) visiveis++;
    const detalhe = body.querySelector(`tr[data-detalhe-idx="${tr.dataset.idx}"]`);
    if (detalhe && !bate) detalhe.style.display = 'none';
  });
  if (contador) contador.textContent = t ? `Mostrando ${visiveis} de ${linhas.length} linha(s) (filtrado).` : '';
}

document.querySelectorAll('.tabela-filtro').forEach((input) => {
  input.addEventListener('input', () => aplicarFiltroTabela(input.dataset.prefixo, input.value));
});

// SPEs das linhas ATUALMENTE visiveis (apos filtro) de uma das 3 tabelas
function getSpesVisiveis(prefixo) {
  const body = document.getElementById(`body${prefixo}`);
  if (!body || !ultimoResultado) return [];
  return Array.from(body.querySelectorAll('tr[data-idx]'))
    .filter((tr) => tr.style.display !== 'none')
    .map((tr) => {
      const r = ultimoResultado.resultados[parseInt(tr.dataset.idx, 10)];
      return (r && (r._spe || r.SPE)) || '';
    })
    .filter(Boolean);
}

function tabelaEstaFiltrada(prefixo) {
  const body = document.getElementById(`body${prefixo}`);
  if (!body) return false;
  return Array.from(body.querySelectorAll('tr[data-idx]')).some((tr) => tr.style.display === 'none');
}

// botoes de exportar/enviar de cada relatorio (Pendencias/Faturadas/Transito)
// - "grupo" no data-attribute filtra so aquelas linhas; se a tabela estiver
// com um filtro de busca ativo, manda so as SPEs visiveis (nao o grupo todo)
document.querySelectorAll('.baixar-excel-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const prefixo = btn.dataset.grupo.charAt(0).toUpperCase() + btn.dataset.grupo.slice(1);
    const q = tabelaEstaFiltrada(prefixo) ? `&spes=${encodeURIComponent(getSpesVisiveis(prefixo).join(','))}` : '';
    window.location.href = `/api/status-diario/baixar-excel?grupo=${btn.dataset.grupo}${q}`;
  });
});

document.querySelectorAll('.baixar-pdf-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const prefixo = btn.dataset.grupo.charAt(0).toUpperCase() + btn.dataset.grupo.slice(1);
    const q = tabelaEstaFiltrada(prefixo) ? `&spes=${encodeURIComponent(getSpesVisiveis(prefixo).join(','))}` : '';
    window.location.href = `/api/status-diario/baixar-pdf?grupo=${btn.dataset.grupo}${q}`;
  });
});

// com Outlook, abre um rascunho pra revisar. Com SMTP configurado o e-mail sai
// na hora, sem rascunho - por isso pede confirmacao antes
let smtpConfigurado = false;
fetchJSON('/api/config').then((data) => {
  smtpConfigurado = data.smtpConfigurado;
  if (!smtpConfigurado) return;
  document.querySelectorAll('.enviar-email-btn, #enviarEmailBtn').forEach((btn) => {
    btn.textContent = btn.textContent.replace(/Abrir rascunho( no Outlook)?/, 'Enviar e-mail');
  });
}).catch(() => {});

async function enviarRelatorio(msg, dados) {
  if (smtpConfigurado && !confirm(`Enviar o e-mail agora para ${dados.para || 'os destinatários das Configurações'}?`)) return;
  msg.textContent = smtpConfigurado ? 'Enviando...' : 'Abrindo rascunho no Outlook...';
  try {
    const envio = await fetchJSON('/api/status-diario/enviar-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dados),
    });
    msg.textContent = envio.via === 'smtp' ? 'E-mail enviado!' : 'Rascunho aberto no Outlook - revise e clique em Enviar.';
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
  }
}

document.querySelectorAll('.enviar-email-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const card = btn.closest('.card');
    const para = card.querySelector('.email-para').value;
    const anexarExcel = card.querySelector('.email-anexar').value === 'true';
    const anexarPdf = card.querySelector('.email-anexar-pdf').value === 'true';
    const mensagem = card.querySelector('.email-mensagem').value;
    const msg = card.querySelector('.email-msg');
    const prefixo = btn.dataset.grupo.charAt(0).toUpperCase() + btn.dataset.grupo.slice(1);
    const spes = tabelaEstaFiltrada(prefixo) ? getSpesVisiveis(prefixo) : null;
    await enviarRelatorio(msg, { para, anexarExcel, anexarPdf, grupo: btn.dataset.grupo, spes, mensagem });
  });
});

document.getElementById('rodarBtn').addEventListener('click', async () => {
  const msg = document.getElementById('rodarMsg');
  msg.textContent = 'Conferindo se o monitoramento está atualizado...';
  try {
    await garantirMonitoramentoFresco(msg);
    msg.textContent = 'Processando a planilha...';
    const resultado = await fetchJSON('/api/status-diario/rodar', { method: 'POST' });
    msg.textContent = `Concluído: ${resultado.total} linha(s) no relatório, ${resultado.encontrados} encontrada(s) no Ravex.`;
    document.getElementById('ultimaRodada').textContent = new Date().toLocaleString('pt-BR');
    renderResultado(resultado);
    ativarTab('tab-relatorio');
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
  }
});

// ---------- lista manual de SPE ----------
document.getElementById('buscarListaBtn').addEventListener('click', async () => {
  const msg = document.getElementById('listaMsg');
  const spes = document.getElementById('listaSpes').value;
  if (!spes.trim()) {
    msg.textContent = 'Cole ao menos uma SPE.';
    return;
  }
  msg.textContent = 'Conferindo se o monitoramento está atualizado...';
  try {
    await garantirMonitoramentoFresco(msg);
    msg.textContent = 'Buscando...';
    const resultado = await fetchJSON('/api/status-diario/lista/rodar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spes }),
    });
    msg.textContent = `Concluído: ${resultado.total} SPE(s), ${resultado.encontrados} encontrada(s) no Ravex.`;
    document.getElementById('ultimaRodada').textContent = new Date().toLocaleString('pt-BR');
    renderResultado(resultado);
    ativarTab('tab-relatorio');
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
  }
});

// ---------- enviar por e-mail (rascunho manual) ----------
document.getElementById('enviarEmailBtn').addEventListener('click', async () => {
  const msg = document.getElementById('emailMsg');
  const para = document.getElementById('emailPara').value;
  const anexarExcel = document.getElementById('emailAnexar').value === 'true';
  const anexarPdf = document.getElementById('emailAnexarPdf').value === 'true';
  const mensagem = document.getElementById('emailMensagem').value;
  // se qualquer uma das 3 tabelas estiver com filtro de busca ativo, manda so
  // as SPEs visiveis nelas - senao manda o relatorio completo de sempre
  const algumFiltro = ['Pendencia', 'Faturada', 'Transito'].some((p) => tabelaEstaFiltrada(p));
  const spes = algumFiltro ? ['Pendencia', 'Faturada', 'Transito'].flatMap((p) => getSpesVisiveis(p)) : null;
  await enviarRelatorio(msg, { para, anexarExcel, anexarPdf, spes, mensagem });
});

// ---------- envio automatico ----------
document.getElementById('salvarEnvioBtn').addEventListener('click', async () => {
  const envioMsg = document.getElementById('envioMsg');
  try {
    await fetchJSON('/api/status-diario/envio-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        destinatarios: document.getElementById('autoDestinatarios').value.trim(),
        envioAutomatico: document.getElementById('autoLigado').value === 'true',
        horaEnvio: document.getElementById('autoHorario').value,
        anexarExcel: document.getElementById('autoAnexar').value === 'true',
        anexarPdf: document.getElementById('autoAnexarPdf').value === 'true',
      }),
    });
    envioMsg.textContent = 'Salvo!';
    carregarStatus();
  } catch (err) {
    envioMsg.textContent = `Erro: ${err.message}`;
  }
});

// ---------- carrega tudo que ja estiver configurado ----------
async function carregarStatus() {
  const status = await fetchJSON('/api/status-diario/status').catch(() => ({}));

  if (status.filePath) filePathInput.value = status.filePath;
  if (status.filePath && status.speColumn) {
    try {
      await carregarPreview(status.filePath, status.sheetName, status.colunas, status.filtros, status.speColumn);
    } catch {
      document.getElementById('pickFileMsg').textContent = 'Não consegui reler a última planilha configurada (pode ter sido movida/apagada) - escolha de novo.';
    }
  }

  if (status.lastRunDate) document.getElementById('ultimaRodada').textContent = status.lastRunDate;
  if (status.lastResult && status.lastResult.ok) renderResultado(status.lastResult);

  document.getElementById('autoDestinatarios').value = status.destinatarios || '';
  document.getElementById('autoHorario').value = status.horaEnvio || '';
  document.getElementById('autoLigado').value = String(Boolean(status.envioAutomatico));
  document.getElementById('autoAnexar').value = String(status.anexarExcel !== false);
  document.getElementById('autoAnexarPdf').value = String(Boolean(status.anexarPdf));
  if (status.destinatarios && !document.getElementById('emailPara').value) {
    document.getElementById('emailPara').value = status.destinatarios;
  }

  const envioStatusMsg = document.getElementById('envioStatusMsg');
  if (!status.envioAutomatico) {
    envioStatusMsg.textContent = 'Envio automático desligado - você abre o rascunho e clica em Enviar quando quiser.';
  } else {
    envioStatusMsg.textContent = status.enviouHoje
      ? `Já enviou automaticamente hoje, às ${status.horaEnvio}, pra: ${status.destinatarios}`
      : `Ligado - vai enviar automaticamente hoje às ${status.horaEnvio}, pra: ${status.destinatarios}`;
  }

  // se /status falhar (rede, timeout), cai num objeto vazio - sem esse
  // fallback, ler .coresStatus.good de {} quebrava aqui e interrompia o
  // carregamento no meio, deixando a tela sem o relatorio mesmo ele
  // estando salvo certinho no servidor (o "reseta sozinho" que foi reportado)
  const cores = status.coresStatus || {};
  document.getElementById('corGood').value = cores.good || '#0ca30c';
  document.getElementById('corWarning').value = cores.warning || '#fab219';
  document.getElementById('corCritical').value = cores.critical || '#e66767';
  document.getElementById('corCabecalhoFundo').value = cores.cabecalhoFundo || '#131722';
  document.getElementById('corCabecalhoTexto').value = cores.cabecalhoTexto || '#ffffff';
  document.getElementById('statusVerdeText').value = (status.statusVerde || []).join('\n');
  document.getElementById('statusVermelhoText').value = (status.statusVermelho || []).join('\n');
}

// ---------- configuracoes: cores e categorias de status ----------
document.getElementById('salvarCoresBtn').addEventListener('click', async () => {
  const msg = document.getElementById('coresMsg');
  const statusVerde = document.getElementById('statusVerdeText').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const statusVermelho = document.getElementById('statusVermelhoText').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const coresStatus = {
    good: document.getElementById('corGood').value,
    warning: document.getElementById('corWarning').value,
    critical: document.getElementById('corCritical').value,
    cabecalhoFundo: document.getElementById('corCabecalhoFundo').value,
    cabecalhoTexto: document.getElementById('corCabecalhoTexto').value,
  };
  try {
    await fetchJSON('/api/status-diario/config-cores', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statusVerde, statusVermelho, coresStatus }),
    });
    msg.textContent = 'Salvo! Vale a partir da próxima verificação.';
    if (ultimoResultado) renderResultado(ultimoResultado);
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
  }
});

// o log de atividades agora e uma pagina principal separada (log.html, mostra
// tudo do painel) - nao precisa de um widget duplicado aqui

// ---------- ativar rastreador no Trafegus (placa especifica, sub-aba propria) ----------
const trafegusToggleBtn = document.getElementById('trafegusToggleVisivelBtn');
trafegusToggleBtn.addEventListener('click', () => {
  const visivelAgora = trafegusToggleBtn.dataset.visivel === 'true';
  const novoValor = !visivelAgora;
  trafegusToggleBtn.dataset.visivel = String(novoValor);
  trafegusToggleBtn.textContent = novoValor ? '👁️ Mostrar navegador: Sim' : '🙈 Mostrar navegador: Não';
  document.getElementById('trafegusVisivelHint').style.display = novoValor ? 'block' : 'none';
});

// pega a placa de cada linha do relatorio ja processado (aba Relatorio) -
// a coluna "Placa" vem no formato "cavalo / carreta" (ex: "ESU0G18 /
// ATW3A50"), e o Trafegus so quer o cavalo (Veiculo Motor), entao pega so o
// que vem antes da primeira "/"
document.getElementById('trafegusCarregarRelatorioBtn').addEventListener('click', () => {
  const msg = document.getElementById('trafegusMsg');
  if (!ultimoResultado || !ultimoResultado.resultados || !ultimoResultado.resultados.length) {
    msg.textContent = 'Nenhum relatório carregado ainda - rode a verificação da planilha na aba Relatório primeiro.';
    return;
  }
  const colunaPlaca = (ultimoResultado.colunas || []).find((c) => c.trim().toLowerCase() === 'placa');
  if (!colunaPlaca) {
    msg.textContent = 'Não encontrei uma coluna "Placa" no relatório atual.';
    return;
  }
  const placas = [...new Set(
    ultimoResultado.resultados
      .map((r) => String(r[colunaPlaca] || '').split('/')[0].trim())
      .filter(Boolean)
  )];
  if (placas.length === 0) {
    msg.textContent = 'Nenhuma placa encontrada no relatório atual.';
    return;
  }
  document.getElementById('trafegusPlacas').value = placas.join('\n');
  msg.textContent = `${placas.length} placa(s) carregada(s) do relatório atual (só o cavalo, sem a carreta).`;
});

document.getElementById('trafegusAtivarBtn').addEventListener('click', async () => {
  const msg = document.getElementById('trafegusMsg');
  const logEl = document.getElementById('trafegusLog');
  const resultadoEl = document.getElementById('trafegusResultado');
  const relatorioCard = document.getElementById('trafegusRelatorioCard');
  const placas = document.getElementById('trafegusPlacas').value
    .split('\n').map((s) => s.trim()).filter(Boolean);

  if (placas.length === 0) {
    msg.textContent = 'Cole ao menos uma placa.';
    return;
  }
  if (placas.length > 1 && !confirm(`Vai tentar ativar ${placas.length} placas de uma vez. Recomendo testar com 1 placa primeiro se ainda não usou. Continuar mesmo assim?`)) {
    return;
  }

  const mostrarNavegador = trafegusToggleBtn.dataset.visivel === 'true';
  const esperaPlacaSegundos = parseInt(document.getElementById('trafegusEsperaPlaca').value, 10) || 60;
  const btn = document.getElementById('trafegusAtivarBtn');
  btn.disabled = true;
  logEl.style.display = 'block';
  logEl.textContent = '';
  resultadoEl.innerHTML = '';
  relatorioCard.style.display = 'none';
  msg.textContent = mostrarNavegador ? 'Abrindo o Trafegus numa janela visível - acompanhe...' : 'Rodando em segundo plano (sem janela visível)...';

  try {
    await fetchJSON('/api/status-diario/trafegus/ativar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placas, headless: !mostrarNavegador, esperaPlacaSegundos }),
    });
    pollTrafegus(msg, logEl, resultadoEl, relatorioCard, btn);
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
    btn.disabled = false;
  }
});

function pollTrafegus(msg, logEl, resultadoEl, relatorioCard, btn) {
  const poll = setInterval(async () => {
    const status = await fetchJSON('/api/status-diario/trafegus/status').catch(() => null);
    if (!status) return;
    logEl.textContent = (status.log || []).map((l) => `[${formatDateTime(l.time)}] ${l.message}`).join('\n');
    logEl.scrollTop = logEl.scrollHeight;
    if (!status.running) {
      clearInterval(poll);
      btn.disabled = false;
      relatorioCard.style.display = 'block';
      if (status.lastResult && status.lastResult.ok) {
        msg.textContent = '✅ Concluído - veja o relatório abaixo.';
        const ICONE = { ativado: '✅', ja_ativo: 'ℹ️', nao_encontrado: '⛔', erro: '⚠️' };
        const NOME_STATUS = { ativado: 'Ativado agora', ja_ativo: 'Já estava ativo', nao_encontrado: 'Não encontrada no Trafegus', erro: 'Erro' };
        resultadoEl.innerHTML = Object.entries(status.lastResult.resultado || {}).map(([placa, r]) => `
          <div class="alerta-linha" style="background:var(--surface-2); color:var(--text-secondary);">
            ${ICONE[r.status] || '•'} <b>${escapeHtml(placa)}</b> — ${escapeHtml(NOME_STATUS[r.status] || r.status)}: ${escapeHtml(r.mensagem)}
          </div>
        `).join('');
      } else {
        msg.textContent = `⛔ Falhou: ${status.lastResult ? status.lastResult.error : 'erro desconhecido'}`;
        resultadoEl.innerHTML = `<div class="alerta-linha">⛔ ${escapeHtml(status.lastResult ? status.lastResult.error : 'erro desconhecido')}</div>`;
      }
    }
  }, 1500);
}

// ---------- verificacao cadastral no Ravex (motorista por CPF / veiculo por placa) ----------
function criarToggleVisivel(btnId) {
  const btn = document.getElementById(btnId);
  btn.addEventListener('click', () => {
    const novoValor = btn.dataset.visivel !== 'true';
    btn.dataset.visivel = String(novoValor);
    btn.textContent = novoValor ? '👁️ Mostrar navegador: Sim' : '🙈 Mostrar navegador: Não';
  });
  return btn;
}
const motoristaToggleBtn = criarToggleVisivel('motoristaToggleVisivelBtn');
const veiculoToggleBtn = criarToggleVisivel('veiculoToggleVisivelBtn');

// renderiza o resultado de uma verificacao cadastral (motorista ou veiculo) -
// mais rico que o do Trafegus: alem do status, mostra situacao cadastral e
// observacao quando existirem
function pollVerificacaoCadastral(statusUrl, msg, logEl, resultadoEl, relatorioCard, btn) {
  const poll = setInterval(async () => {
    const status = await fetchJSON(statusUrl).catch(() => null);
    if (!status) return;
    logEl.textContent = (status.log || []).map((l) => `[${formatDateTime(l.time)}] ${l.message}`).join('\n');
    logEl.scrollTop = logEl.scrollHeight;
    if (!status.running) {
      clearInterval(poll);
      btn.disabled = false;
      relatorioCard.style.display = 'block';
      if (status.lastResult && status.lastResult.ok) {
        msg.textContent = '✅ Concluído - veja o relatório abaixo.';
        const ICONE = { consulta_criada: '✅', nao_encontrado: '⛔', erro: '⚠️' };
        resultadoEl.innerHTML = Object.entries(status.lastResult.resultado || {}).map(([chave, r]) => `
          <div class="alerta-linha" style="background:var(--surface-2); color:var(--text-secondary); display:block;">
            <div>${ICONE[r.status] || '•'} <b>${escapeHtml(chave)}</b> — ${escapeHtml(r.mensagem || '')}</div>
            ${r.situacaoCadastral ? `<div style="margin-top:4px;">📋 Situação cadastral: <b>${escapeHtml(r.situacaoCadastral)}</b></div>` : ''}
            ${r.observacao ? `<div>📝 Observação: ${escapeHtml(r.observacao)}</div>` : ''}
          </div>
        `).join('');
      } else {
        msg.textContent = `⛔ Falhou: ${status.lastResult ? status.lastResult.error : 'erro desconhecido'}`;
        resultadoEl.innerHTML = `<div class="alerta-linha">⛔ ${escapeHtml(status.lastResult ? status.lastResult.error : 'erro desconhecido')}</div>`;
      }
    }
  }, 1500);
}

document.getElementById('motoristaVerificarBtn').addEventListener('click', async () => {
  const msg = document.getElementById('motoristaMsg');
  const logEl = document.getElementById('motoristaLog');
  const resultadoEl = document.getElementById('motoristaResultado');
  const relatorioCard = document.getElementById('motoristaRelatorioCard');
  const cpfs = document.getElementById('motoristaCpfs').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const tiposConsulta = [
    document.getElementById('motoristaTipoCadastral').checked ? 'cadastral' : null,
    document.getElementById('motoristaTipoRestricoes').checked ? 'restricoes' : null,
  ].filter(Boolean);
  const esperaStatusSegundos = parseInt(document.getElementById('motoristaEsperaStatus').value, 10) || 90;

  if (cpfs.length === 0) {
    msg.textContent = 'Cole ao menos um CPF.';
    return;
  }
  if (tiposConsulta.length === 0) {
    msg.textContent = 'Marque ao menos um tipo de consulta.';
    return;
  }
  const totalOperacoes = cpfs.length * tiposConsulta.length;
  if (totalOperacoes > 1 && !confirm(`Vai fazer ${totalOperacoes} consulta(s) no total (${cpfs.length} CPF(s) × ${tiposConsulta.length} tipo(s)), uma por vez, sequencial. Continuar?`)) return;

  const mostrarNavegador = motoristaToggleBtn.dataset.visivel === 'true';
  const btn = document.getElementById('motoristaVerificarBtn');
  btn.disabled = true;
  logEl.style.display = 'block';
  logEl.textContent = '';
  resultadoEl.innerHTML = '';
  relatorioCard.style.display = 'none';
  msg.textContent = mostrarNavegador ? 'Abrindo o Ravex numa janela visível - acompanhe...' : 'Rodando em segundo plano (sem janela visível)...';

  try {
    await fetchJSON('/api/status-diario/verificar-motorista', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cpfs, tiposConsulta, esperaStatusSegundos, headless: !mostrarNavegador }),
    });
    pollVerificacaoCadastral('/api/status-diario/verificar-motorista/status', msg, logEl, resultadoEl, relatorioCard, btn);
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
    btn.disabled = false;
  }
});

// pega a placa de cada linha do relatorio ja processado - so o cavalo,
// antes da primeira "/" (mesma logica ja usada na aba do Trafegus)
document.getElementById('veiculoCarregarRelatorioBtn').addEventListener('click', () => {
  const msg = document.getElementById('veiculoMsg');
  if (!ultimoResultado || !ultimoResultado.resultados || !ultimoResultado.resultados.length) {
    msg.textContent = 'Nenhum relatório carregado ainda - rode a verificação da planilha na aba Relatório primeiro.';
    return;
  }
  const colunaPlaca = (ultimoResultado.colunas || []).find((c) => c.trim().toLowerCase() === 'placa');
  if (!colunaPlaca) {
    msg.textContent = 'Não encontrei uma coluna "Placa" no relatório atual.';
    return;
  }
  const placas = [...new Set(
    ultimoResultado.resultados
      .map((r) => String(r[colunaPlaca] || '').split('/')[0].trim())
      .filter(Boolean)
  )];
  if (placas.length === 0) {
    msg.textContent = 'Nenhuma placa encontrada no relatório atual.';
    return;
  }
  document.getElementById('veiculoPlacas').value = placas.join('\n');
  msg.textContent = `${placas.length} placa(s) carregada(s) do relatório atual (só o cavalo, sem a carreta).`;
});

document.getElementById('veiculoVerificarBtn').addEventListener('click', async () => {
  const msg = document.getElementById('veiculoMsg');
  const logEl = document.getElementById('veiculoLog');
  const resultadoEl = document.getElementById('veiculoResultado');
  const relatorioCard = document.getElementById('veiculoRelatorioCard');
  const placas = document.getElementById('veiculoPlacas').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const esperaStatusSegundos = parseInt(document.getElementById('veiculoEsperaStatus').value, 10) || 90;

  if (placas.length === 0) {
    msg.textContent = 'Cole ao menos uma placa.';
    return;
  }
  if (placas.length > 1 && !confirm(`Vai verificar ${placas.length} placas de uma vez (uma por vez, sequencial). Continuar?`)) return;

  const mostrarNavegador = veiculoToggleBtn.dataset.visivel === 'true';
  const btn = document.getElementById('veiculoVerificarBtn');
  btn.disabled = true;
  logEl.style.display = 'block';
  logEl.textContent = '';
  resultadoEl.innerHTML = '';
  relatorioCard.style.display = 'none';
  msg.textContent = mostrarNavegador ? 'Abrindo o Ravex numa janela visível - acompanhe...' : 'Rodando em segundo plano (sem janela visível)...';

  try {
    await fetchJSON('/api/status-diario/verificar-veiculo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placas, esperaStatusSegundos, headless: !mostrarNavegador }),
    });
    pollVerificacaoCadastral('/api/status-diario/verificar-veiculo/status', msg, logEl, resultadoEl, relatorioCard, btn);
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
    btn.disabled = false;
  }
});

document.getElementById('motoristaBaixarExcelBtn').addEventListener('click', () => {
  window.location.href = '/api/status-diario/verificar-motorista/baixar-excel';
});

document.getElementById('veiculoBaixarExcelBtn').addEventListener('click', () => {
  window.location.href = '/api/status-diario/verificar-veiculo/baixar-excel';
});

// botao manual pra recarregar o ultimo relatorio salvo, sem precisar sair
// e voltar na aba - pedido explicito do usuario como reforco caso o
// carregamento automatico falhe silenciosamente por algum motivo (rede,
// timeout) e a tela pareca ter "resetado" o relatorio
document.getElementById('atualizarRelatorioBtn').addEventListener('click', async () => {
  const btn = document.getElementById('atualizarRelatorioBtn');
  const msg = document.getElementById('rodarMsg');
  btn.disabled = true;
  msg.textContent = 'Atualizando...';
  try {
    await carregarStatus();
    msg.textContent = 'Relatório atualizado a partir do que está salvo no servidor.';
  } catch (err) {
    msg.textContent = `Erro ao atualizar: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

carregarPasta();
carregarStatus();
