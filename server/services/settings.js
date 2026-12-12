const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Guarda credenciais do Ravex e a senha de acesso ao painel. Fica fora do git
// (config/secrets.json esta no .gitignore) - so existe na maquina do usuario.
const SECRETS_FILE = path.resolve(__dirname, '../../config/secrets.json');

function readSecrets() {
  if (!fs.existsSync(SECRETS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function writeSecrets(data) {
  fs.mkdirSync(path.dirname(SECRETS_FILE), { recursive: true });
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(data, null, 2));
}

// --- credenciais do Ravex ---
// se ainda nao foram salvas pela tela de Configuracoes, cai pro .env (compatibilidade)
function getRavexCredentials() {
  const s = readSecrets();
  return {
    username: s.ravexUsername || process.env.RAVEX_USERNAME || '',
    password: s.ravexPassword || process.env.RAVEX_PASSWORD || '',
  };
}

function setRavexCredentials(username, password) {
  const s = readSecrets();
  if (username !== undefined && username !== null) s.ravexUsername = username;
  if (password) s.ravexPassword = password; // string vazia = manter a atual
  writeSecrets(s);
}

// --- credenciais do Trafegus (ativacao de rastreador) ---
function getTrafegusCredentials() {
  const s = readSecrets();
  return {
    username: s.trafegusUsername || '',
    password: s.trafegusPassword || '',
  };
}

function setTrafegusCredentials(username, password) {
  const s = readSecrets();
  if (username !== undefined && username !== null) s.trafegusUsername = username;
  if (password) s.trafegusPassword = password; // string vazia = manter a atual
  writeSecrets(s);
}

// --- senha de acesso ao painel ---
// APP_PASSWORD (ambiente) e a senha usada na nuvem, onde o disco e apagado a
// cada reinicio. Se uma senha for salva pela tela, ela passa a valer.
function senhaDoAmbiente() {
  return process.env.APP_PASSWORD || '';
}

// true quando o servidor escuta alem do proprio PC (Docker/nuvem)
function estaExposto() {
  return !['127.0.0.1', 'localhost', '::1'].includes(process.env.HOST || '127.0.0.1');
}

function hashPassword(password, salt) {
  const usedSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, usedSalt, 64).toString('hex');
  return { salt: usedSalt, hash };
}

function isAppPasswordConfigured() {
  const s = readSecrets();
  return Boolean((s.appAuth && s.appAuth.hash) || senhaDoAmbiente());
}

function setAppPassword(password) {
  const s = readSecrets();
  s.appAuth = hashPassword(password);
  writeSecrets(s);
}

function verifyAppPassword(password) {
  const s = readSecrets();
  if (!s.appAuth || !s.appAuth.hash) {
    if (!senhaDoAmbiente()) return false;
    const sha = (t) => crypto.createHash('sha256').update(String(t)).digest();
    return crypto.timingSafeEqual(sha(password), sha(senhaDoAmbiente()));
  }
  const attempt = hashPassword(password, s.appAuth.salt);
  const a = Buffer.from(attempt.hash, 'hex');
  const b = Buffer.from(s.appAuth.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  getRavexCredentials,
  setRavexCredentials,
  getTrafegusCredentials,
  setTrafegusCredentials,
  isAppPasswordConfigured,
  setAppPassword,
  verifyAppPassword,
  estaExposto,
};
