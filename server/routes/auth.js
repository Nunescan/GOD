const express = require('express');
const settings = require('../services/settings');
const { createSession, destroySession, SESSION_COOKIE, parseCookies } = require('../middleware/auth');

const COOKIE_OPTS = { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 7 };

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
    const { password } = req.body || {};
    if (!password || password.length < 4) {
      return res.status(400).json({ ok: false, error: 'A senha precisa ter pelo menos 4 caracteres' });
    }
    settings.setAppPassword(password);
    res.cookie(SESSION_COOKIE, createSession(), COOKIE_OPTS);
    res.json({ ok: true });
    if (onLoginSuccess) onLoginSuccess();
  });

  router.post('/login', (req, res) => {
    if (!settings.isAppPasswordConfigured()) {
      return res.status(409).json({ ok: false, error: 'Nenhuma senha configurada ainda' });
    }
    const { password } = req.body || {};
    if (!password || !settings.verifyAppPassword(password)) {
      return res.status(401).json({ ok: false, error: 'Senha incorreta' });
    }
    res.cookie(SESSION_COOKIE, createSession(), COOKIE_OPTS);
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
