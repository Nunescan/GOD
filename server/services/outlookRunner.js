const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const activityLog = require('./activityLog');

// Ponte com o Outlook instalado no Windows: um CLI Python (outlook/cli.py)
// chamado por comando. Cada chamada roda, imprime log ao vivo (capturado aqui)
// e termina - nada fica rodando em segundo plano depois que o comando acaba.
// So funciona no Windows com Outlook; fora dele (Docker/nuvem) o envio de
// e-mail vai por SMTP (ver emailSender.js).
const OUTLOOK_DIR = path.resolve(__dirname, '../../outlook');
const VENV_PYTHON = path.join(OUTLOOK_DIR, 'venv', 'Scripts', 'python.exe');
const CLI_PATH = path.join(OUTLOOK_DIR, 'cli.py');
const MAX_LOG_LINES = 500;

const state = {
  running: false,
  command: null,
  startedAt: null,
  finishedAt: null,
  lastExitCode: null,
  lastResult: null,
  log: [],
};

function pushLog(chunk) {
  String(chunk)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .forEach((message) => {
      if (message.startsWith('RESULT:')) {
        try {
          state.lastResult = JSON.parse(message.slice('RESULT:'.length));
        } catch {
          // ignora linha RESULT: malformada, nao interrompe o log
        }
        return;
      }
      state.log.push({ time: new Date().toISOString(), message });
    });

  if (state.log.length > MAX_LOG_LINES) {
    state.log.splice(0, state.log.length - MAX_LOG_LINES);
  }
}

function isInstalled() {
  return fs.existsSync(VENV_PYTHON);
}

function run(commandArgs, label, aoTerminar) {
  if (state.running) return { ok: false, error: 'Já existe um comando do Outlook em andamento' };
  if (!isInstalled()) {
    return { ok: false, error: 'Integração com o Outlook não instalada (outlook/venv). Rode scripts/instalar-outlook.bat primeiro.' };
  }

  state.log = [];
  state.lastResult = null;
  state.lastExitCode = null;
  state.command = label;
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.running = true;

  pushLog(`Executando: ${label}`);

  const proc = spawn(VENV_PYTHON, [CLI_PATH, ...commandArgs], {
    cwd: OUTLOOK_DIR,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });

  proc.stdout.on('data', pushLog);
  proc.stderr.on('data', pushLog);

  // 'close' (e nao 'exit') garante que todo o stdout ja foi lido - senao a
  // linha RESULT: podia chegar depois de o comando ja constar como terminado
  proc.on('close', (code) => {
    if (!state.running) return; // ja encerrado pelo evento 'error'
    state.running = false;
    state.lastExitCode = code;
    state.finishedAt = new Date().toISOString();
    const detalhe = code === 0 ? 'Concluído com sucesso.' : `Encerrado com erro (código ${code}).`;
    pushLog(detalhe);
    activityLog.add({ tipo: 'outlook', titulo: label, detalhe, ok: code === 0 });
    if (aoTerminar) aoTerminar();
  });

  proc.on('error', (err) => {
    state.running = false;
    state.lastExitCode = -1;
    state.finishedAt = new Date().toISOString();
    pushLog(`Erro ao iniciar: ${err.message}`);
    if (aoTerminar) aoTerminar();
  });

  return { ok: true };
}

function getStatus() {
  return { ...state, installed: isInstalled() };
}

// resolve com o status final quando o comando atual terminar
function esperarTerminar() {
  return new Promise((resolve) => {
    if (!state.running) return resolve(getStatus());
    const poll = setInterval(() => {
      if (state.running) return;
      clearInterval(poll);
      resolve(getStatus());
    }, 500);
  });
}

/**
 * Cria o e-mail no Outlook. Por padrao so ABRE o rascunho pro usuario revisar
 * e clicar em Enviar; automatico=true manda de verdade, sem janela (usado so
 * pelo envio agendado, que fica desligado por padrao).
 * O HTML vai por arquivo temporario, nao por argumento de linha de comando,
 * pra nao ter problema com aspas/quebra de linha/limite de tamanho.
 */
function enviarEmail({ para, assunto, html, anexos = [], automatico = false }) {
  const tmpFile = path.join(os.tmpdir(), `painel-email-${Date.now()}-${Math.round(Math.random() * 1e6)}.html`);
  fs.writeFileSync(tmpFile, html || '', 'utf-8');
  const limpar = () => fs.rm(tmpFile, { force: true }, () => {});

  const args = ['enviar-email', '--corpo-html-arquivo', tmpFile];
  if (para) args.push(`--para=${para}`);
  if (assunto) args.push(`--assunto=${assunto}`);
  anexos.filter(Boolean).forEach((caminho) => args.push('--anexo', caminho));
  if (automatico) args.push('--auto');

  const result = run(args, automatico ? 'Enviar e-mail automaticamente' : 'Abrir rascunho de e-mail', limpar);
  if (!result.ok) limpar();
  return result;
}

module.exports = {
  buscarAnexo: (pasta, assunto, destino) => run(
    ['buscar-anexo', '--pasta', pasta, ...(assunto ? ['--assunto', assunto] : []), '--destino', destino],
    `Buscar anexo de e-mail - ${pasta}`
  ),
  buscarEmails: (pasta, palavras, limite) => run(
    ['buscar-emails', '--pasta', pasta, ...(palavras ? ['--palavras', palavras] : []), '--limite', String(limite || 50)],
    `Buscar e-mails - ${pasta}`
  ),
  enviarEmail,
  esperarTerminar,
  getStatus,
  isInstalled,
};
