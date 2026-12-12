// Preferencias gravadas no config.json: e-mail do relatorio, colunas do Ravex e
// horario do robo. Fica no topo da tela de Configuracoes (settings.html).

const $cfg = (id) => document.getElementById(id);
const cfgCorpo = $cfg('cfgCorpo');
const cfgAssunto = $cfg('cfgAssunto');
const preferenciasMsg = $cfg('preferenciasMsg');
let corpoPadrao = '';

// as variaveis entram no ultimo campo em que o usuario mexeu (assunto ou corpo)
let campoAtivo = cfgCorpo;
[cfgCorpo, cfgAssunto].forEach((campo) => campo.addEventListener('focus', () => { campoAtivo = campo; }));

function montarChips(areaId, variaveis, destinoFixo) {
  const area = $cfg(areaId);
  area.innerHTML = '';
  Object.entries(variaveis).forEach(([nome, descricao]) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.textContent = `{{${nome}}}`;
    chip.title = descricao;
    chip.addEventListener('click', () => {
      const campo = destinoFixo || campoAtivo;
      campo.setRangeText(chip.textContent, campo.selectionStart, campo.selectionEnd, 'end');
      campo.focus();
    });
    area.appendChild(chip);
  });
}

function mostrarMsg(texto, erro) {
  preferenciasMsg.textContent = texto;
  preferenciasMsg.classList.toggle('error', Boolean(erro));
}

async function carregarPreferencias() {
  try {
    const { config, opcoes, smtpConfigurado } = await fetchJSON('/api/config');
    corpoPadrao = opcoes.corpoPadrao;
    $cfg('cfgDestinatarios').value = config.email.destinatarios;
    cfgAssunto.value = config.email.assunto;
    cfgCorpo.value = config.email.corpo;
    $cfg('cfgHorario').value = config.robo.horarioExecucao;
    $cfg('cfgIntervalo').value = config.robo.intervaloMinutos;
    $cfg('modoEnvio').textContent = smtpConfigurado
      ? 'SMTP configurado: ao clicar em enviar, o e-mail sai direto, sem rascunho.'
      : 'Envio pelo Outlook deste PC: abre o rascunho preenchido pra você revisar e clicar em Enviar.';

    montarChips('chipsGerais', opcoes.variaveis.gerais);
    montarChips('chipsCarga', opcoes.variaveis.carga);
    montarChips('chipsBlocos', opcoes.variaveis.blocos, cfgCorpo); // tabela nao cabe no assunto

    $cfg('cfgColunas').innerHTML = opcoes.colunasRavex.map(({ id, label }) => `
      <label><input type="checkbox" value="${id}" ${config.relatorio.colunasRavex.includes(id) ? 'checked' : ''}> ${label}</label>
    `).join('');
  } catch (err) {
    mostrarMsg(`Erro ao carregar: ${err.message}`, true);
  }
}

$cfg('preferenciasForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  mostrarMsg('Salvando...');
  try {
    const { avisos } = await fetchJSON('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: {
          destinatarios: $cfg('cfgDestinatarios').value,
          assunto: cfgAssunto.value,
          corpo: cfgCorpo.value,
        },
        robo: {
          horarioExecucao: $cfg('cfgHorario').value,
          intervaloMinutos: Number($cfg('cfgIntervalo').value || 0),
        },
        relatorio: {
          colunasRavex: [...document.querySelectorAll('#cfgColunas input:checked')].map((cb) => cb.value),
        },
      }),
    });
    await carregarPreferencias();
    mostrarMsg(['Salvo! Já está valendo.', ...avisos].join(' '));
  } catch (err) {
    mostrarMsg(err.message, true);
  }
});

$cfg('previaBtn').addEventListener('click', async () => {
  const msg = $cfg('previaMsg');
  msg.textContent = 'Montando...';
  try {
    const previa = await fetchJSON('/api/config/previa-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assunto: cfgAssunto.value, corpo: cfgCorpo.value }),
    });
    $cfg('previaArea').style.display = 'block';
    $cfg('previaAssunto').textContent = previa.assunto;
    $cfg('previaFrame').srcdoc = previa.html;
    msg.textContent = [previa.exemplo ? 'Com cargas de exemplo.' : 'Com as cargas do último relatório.', ...previa.avisos].join(' ');
  } catch (err) {
    msg.textContent = `Erro: ${err.message}`;
  }
});

$cfg('restaurarCorpoBtn').addEventListener('click', () => {
  if (cfgCorpo.value !== corpoPadrao && !confirm('Trocar o texto atual pelo padrão?')) return;
  cfgCorpo.value = corpoPadrao;
});

carregarPreferencias();
