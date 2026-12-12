startClock(document.getElementById('clock'), document.getElementById('dateLabel'));

const TIPO_ICON = {
  ravex: '🌐',
  outlook: '📧',
  cabotagem: '🚢',
  'spe-lookup': '🔎',
  'status-diario': '📋',
};

async function carregarLog() {
  const body = document.getElementById('logBody');
  const vazio = document.getElementById('logVazio');
  try {
    const atividades = await fetchJSON('/api/log');
    vazio.style.display = atividades.length === 0 ? 'block' : 'none';
    document.getElementById('ultimaAtividade').textContent = atividades.length ? formatDateTime(atividades[0].time) : '--';
    body.innerHTML = atividades.map((a) => `
      <tr>
        <td>${formatDateTime(a.time)}</td>
        <td>${TIPO_ICON[a.tipo] || '•'} ${a.tipo}</td>
        <td><span class="badge ${a.ok ? 'good' : 'critical'}">${a.ok ? '✅' : '⛔'} ${a.titulo}</span></td>
        <td>${a.detalhe || '-'}</td>
      </tr>
    `).join('');
  } catch (err) {
    vazio.style.display = 'block';
    vazio.textContent = `Erro ao carregar: ${err.message}`;
  }
}

document.getElementById('atualizarBtn').addEventListener('click', carregarLog);

carregarLog();
setInterval(carregarLog, 15000);
