const express = require('express');
const settings = require('../services/settings');
const { createSession, destroySession, SESSION_COOKIE, parseCookies } = require('../middleware/auth');

const COOKIE_OPTS = { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 7 };

function abrirSessao(req, res) {
  // secure so com HTTPS (nuvem) - no http://localhost o cookie seria descartado
  res.cookie(SESSION_COOKIE, createSession(), { ...COOKIE_OPTS, secure: req.secure });
}

// trava tentativa e erro de senha: 10 erros do mesmo IP = 15 minutos de espera
const MAX_ERROS = 10;
const BLOQUEIO_MS = 15 * 60 * 1000;
const errosPorIp = new Map();

function bloqueado(ip) {
  const e = errosPorIp.get(ip);
  if (e && e.expiraEm < Date.now()) errosPorIp.delete(ip);
  else if (e && e.total >= MAX_ERROS) return true;
  return false;
}

function registrarErro(ip) {
  const e = errosPorIp.get(ip) || { total: 0 };
  errosPorIp.set(ip, { total: e.total + 1, expiraEm: Date.now() + BLOQUEIO_MS });
}

// onLoginSuccess e opcional - se passado, e chamado (sem esperar) toda vez
// que alguem entra no painel, pra disparar a atualizacao do Ravex sem
// precisar que a pessoa clique em nada (pedido explicito do usuario: nao
// quer ter que atualizar manualmente toda vez que entra)
module.exports = function criarRotasAuth(onLoginSuccess) {
  const router = express.Router();

  router.get('/status', (req, res) => {
    res.json({ configured: settings.isAppPasswordConfigured() });
  });

  // so funciona uma vez - a primeira pessoa a abrir o painel define a senha
  router.post('/setup', (req, res) => {
    if (settings.isAppPasswordConfigured()) {
      return res.status(409).json({ ok: false, error: 'Já existe uma senha configurada. Altere em Configurações.' });
    }
    // na internet, "quem chegar primeiro cria a senha" entregaria o painel pra
    // qualquer um que achasse o endereco antes do dono
    if (settings.estaExposto()) {
      return res.status(403).json({ ok: false, error: 'Servidor na rede sem senha: defina a variável de ambiente APP_PASSWORD e reinicie.' });
    }
    const { password } = req.body || {};
    if (!password || password.length < 4) {
      return res.status(400).json({ ok: false, error: 'A senha precisa ter pelo menos 4 caracteres' });
    }
    settings.setAppPassword(password);
    abrirSessao(req, res);
    res.json({ ok: true });
    if (onLoginSuccess) onLoginSuccess();
  });

  router.post('/login', (req, res) => {
    if (!settings.isAppPasswordConfigured()) {
      return res.status(409).json({ ok: false, error: 'Nenhuma senha configurada ainda' });
    }
    if (bloqueado(req.ip)) {
      return res.status(429).json({ ok: false, error: 'Muitas tentativas. Espere 15 minutos e tente de novo.' });
    }
    const { password } = req.body || {};
    if (!password || !settings.verifyAppPassword(password)) {
      registrarErro(req.ip);
      return res.status(401).json({ ok: false, error: 'Senha incorreta' });
    }
    errosPorIp.delete(req.ip);
    abrirSessao(req, res);
    res.json({ ok: true });
    if (onLoginSuccess) onLoginSuccess();
  });

  router.post('/logout', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    destroySession(cookies[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE);
    res.json({ ok: true });
  });

  return router;
};
