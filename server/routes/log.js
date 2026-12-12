const express = require('express');
const activityLog = require('../services/activityLog');

const router = express.Router();

// log global: tudo que o painel ja fez (ravex, outlook, cabotagem, status
// diario, alocacoes...) - separado de qualquer aba especifica, pra sempre
// existir independente do que acontecer com as outras abas
router.get('/', (req, res) => {
  res.json(activityLog.list(300));
});

module.exports = router;
