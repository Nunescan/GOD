const express = require('express');
const path = require('path');
const { exec } = require('child_process');
const statusDiario = require('../services/statusDiario');
const cteRunner = require('../services/cteRunner');
const ravexAlocacao = require('../services/ravexAlocacao');
const trafegusAtivacao = require('../services/trafegusAtivacao');
const motoristaVerificacao = require('../services/motoristaVerificacao');
const veiculoVerificacao = require('../services/veiculoVerificacao');
const { pickFile } = require('../services/nativePicker');

const router = express.Router();

// pasta compartilhada onde Trafegus/Ravex/verificacao de motorista salvam os
// prints de diagnostico - caminho fixo definido aqui no servidor, nunca vem
// do corpo da requisicao, por isso e seguro abrir direto no Explorer
const DEBUG_DIR = path.resolve(__dirname, '../../data/downloads/debug');

// nenhuma rota aqui deixa uma excecao escapar sem resposta: um arquivo em
// formato inesperado (ex: .xlsb corrompido) ja derrubou o servidor inteiro
// uma vez por causa disso - agora tudo cai num catch e volta um JSON de erro.

router.get('/pasta', (req, res) => {
  res.json({ pasta: statusDiario.STATUS_DIARIO_DIR });
});

// caminho fixo (definido aqui no servidor, nunca vindo do corpo da
// requisicao) - por isso e seguro abrir direto no Explorer
router.post('/abrir-pasta', (req, res) => {
  exec(`start "" "${statusDiario.STATUS_DIARIO_DIR}"`, { shell: 'cmd.exe' }, (err) => {
    if (err) return res.status(500).json({ ok: false, error: err.message });
    res.json({ ok: true });
  });
});

// pasta de prints de diagnostico (Trafegus, alocacao no Ravex, verificacao
// de motorista) - util pra debugar quando alguma automacao falha
router.post('/abrir-pasta-debug', (req, res) => {
  const fs = require('fs');
  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  exec(`start "" "${DEBUG_DIR}"`, { shell: 'cmd.exe' }, (err) => {
    if (err) return res.status(500).json({ ok: false, error: err.message });
    res.json({ ok: true });
  });
});

router.post('/pick-file', async (req, res) => {
  try {
    const selected = await pickFile(statusDiario.STATUS_DIARIO_DIR);
    res.json({ ok: true, path: selected });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/preview', (req, res) => {
  try {
    const { path: filePath, sheetName } = req.body || {};
    if (!filePath) return res.status(400).json({ ok: false, error: 'Escolha um arquivo' });
    const result = statusDiario.preview(filePath, sheetName);
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/config', (req, res) => {
  res.json(statusDiario.readConfig() || {});
});

// planilha (e aba dela), coluna da SPE, quais colunas mostrar no relatorio, e os filtros
router.post('/config', (req, res) => {
  try {
    const { filePath, sheetName, speColumn, colunas, filtros } = req.body || {};
    if (!filePath || !speColumn || !Array.isArray(colunas) || colunas.length === 0) {
      return res.status(400).json({ ok: false, error: 'Escolha a planilha, a coluna da SPE e ao menos uma coluna pro relatório' });
    }
    const atual = statusDiario.readConfig() || {};
    statusDiario.writeConfig({ ...atual, filePath, sheetName: sheetName || null, speColumn, colunas, filtros: Array.isArray(filtros) ? filtros : [] });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/status', (req, res) => {
  res.json(statusDiario.getStatus());
});

router.post('/rodar', async (req, res) => {
  try {
    const result = await statusDiario.rodar();
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// segunda opcao: lista de SPEs colada direto (sem planilha nenhuma)
router.post('/lista/rodar', (req, res) => {
  try {
    const { spes } = req.body || {};
    if (!spes || !String(spes).trim()) return res.status(400).json({ ok: false, error: 'Cole ao menos uma SPE' });
    const result = statusDiario.lookupSpeManual(spes);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// salva edicoes manuais feitas na tabela do relatorio (o usuario pode
// corrigir/completar valores antes de exportar ou mandar por e-mail)
router.post('/resultado', (req, res) => {
  try {
    const { resultados } = req.body || {};
    if (!Array.isArray(resultados)) return res.status(400).json({ ok: false, error: 'Nada pra salvar' });
    const result = statusDiario.salvarEdicao(resultados);
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// reverifica so uma linha contra o Ravex (ex: depois que o usuario preenche
// uma placa que faltava) - sem precisar rodar o relatorio inteiro de novo
router.post('/reverificar', (req, res) => {
  try {
    const { entry } = req.body || {};
    if (!entry) return res.status(400).json({ ok: false, error: 'Informe a linha a reverificar' });
    const result = statusDiario.reverificarLinha(entry);
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const NOMES_GRUPO = { pendencia: 'Pendências', faturada: 'Faturadas', transito: 'Em Trânsito' };

router.get('/baixar-excel', async (req, res) => {
  try {
    const cfg = statusDiario.readConfig();
    if (!cfg || !cfg.lastResult || !cfg.lastResult.ok) {
      return res.status(400).json({ ok: false, error: 'Rode a verificação antes de exportar' });
    }
    const grupo = req.query.grupo;
    const spes = req.query.spes ? String(req.query.spes).split(',') : null;
    const resultado = statusDiario.filtrarPorSpes(statusDiario.filtrarPorGrupo(cfg.lastResult, grupo), spes);
    const filePath = await statusDiario.gerarPlanilhaBonita(resultado);
    const nome = grupo ? `Status Diario - ${NOMES_GRUPO[grupo] || grupo}.xlsx` : 'Status Diario de Embarques.xlsx';
    res.download(filePath, nome);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/baixar-pdf', async (req, res) => {
  try {
    const cfg = statusDiario.readConfig();
    if (!cfg || !cfg.lastResult || !cfg.lastResult.ok) {
      return res.status(400).json({ ok: false, error: 'Rode a verificação antes de exportar' });
    }
    const grupo = req.query.grupo;
    const spes = req.query.spes ? String(req.query.spes).split(',') : null;
    const resultado = statusDiario.filtrarPorSpes(statusDiario.filtrarPorGrupo(cfg.lastResult, grupo), spes);
    const filePath = await statusDiario.gerarPdf(resultado);
    const nome = grupo ? `Status Diario - ${NOMES_GRUPO[grupo] || grupo}.pdf` : 'Status Diario de Embarques.pdf';
    res.download(filePath, nome);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/enviar-email', async (req, res) => {
  try {
    const cfg = statusDiario.readConfig();
    if (!cfg || !cfg.lastResult || !cfg.lastResult.ok) {
      return res.status(400).json({ ok: false, error: 'Rode a verificação antes de gerar o e-mail' });
    }
    const { para, anexar, anexarExcel, anexarPdf, grupo, spes, mensagem, assunto: assuntoCustom } = req.body || {};
    const resultado = statusDiario.filtrarPorSpes(statusDiario.filtrarPorGrupo(cfg.lastResult, grupo), spes);
    // anexarExcel/anexarPdf sao independentes - da pra mandar so um, os dois,
    // ou nenhum. "anexar" (sem sufixo) continua funcionando como antes, so
    // pro Excel, pra nao quebrar quem ja chamava essa rota do jeito antigo.
    const querExcel = anexarExcel !== undefined ? Boolean(anexarExcel)
      : anexar !== undefined ? Boolean(anexar)
      : cfg.anexarExcel !== false;
    const querPdf = Boolean(anexarPdf);
    const anexos = [];
    if (querExcel) anexos.push(await statusDiario.gerarPlanilhaBonita(resultado));
    if (querPdf) anexos.push(await statusDiario.gerarPdf(resultado));
    const hoje = new Date().toLocaleDateString('pt-BR');
    const assunto = assuntoCustom || `${grupo ? NOMES_GRUPO[grupo] || grupo : 'Status Diário de Embarques'} - ${hoje}`;
    const corpoHtml = statusDiario.gerarEmailHtml(resultado, mensagem);
    const destinatarios = para || cfg.destinatarios || '';
    const result = cteRunner.enviarEmail(destinatarios, assunto, corpoHtml, anexos, false, true);
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// destinatarios (separados por ;), envio automatico (liga/desliga), horario,
// e se deve anexar a planilha bonita no e-mail ou nao
router.post('/envio-config', (req, res) => {
  try {
    const { destinatarios, envioAutomatico, horaEnvio, anexarExcel, anexarPdf } = req.body || {};
    if (envioAutomatico && (!destinatarios || !String(destinatarios).trim())) {
      return res.status(400).json({ ok: false, error: 'Informe pelo menos um destinatário pra ligar o envio automático' });
    }
    if (envioAutomatico && !/^\d{1,2}:\d{2}$/.test(horaEnvio || '')) {
      return res.status(400).json({ ok: false, error: 'Informe um horário válido (ex: 08:00) pra ligar o envio automático' });
    }
    const atual = statusDiario.readConfig() || {};
    statusDiario.writeConfig({
      ...atual,
      destinatarios: destinatarios || '',
      envioAutomatico: Boolean(envioAutomatico),
      horaEnvio: horaEnvio || '',
      anexarExcel: anexarExcel === undefined ? true : Boolean(anexarExcel),
      anexarPdf: Boolean(anexarPdf),
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// dispara a alocacao de verdade no Ravex (navegador visivel, acao com
// consequencia real - ver aviso no topo de ravexAlocacao.js)
router.post('/alocar', (req, res) => {
  try {
    const { spe, placaCavalo, placaCarreta, cpfMotorista } = req.body || {};
    if (!spe || !placaCavalo || !placaCarreta || !cpfMotorista) {
      return res.status(400).json({ ok: false, error: 'Informe SPE, placa do cavalo, placa da carreta e CPF do motorista' });
    }
    const result = ravexAlocacao.iniciarAlocacao({ spe, placaCavalo, placaCarreta, cpfMotorista });
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/alocar/status', (req, res) => {
  res.json(ravexAlocacao.getStatus());
});

// dispara a verificacao de motoristas no Ravex (consulta cadastral ou de
// restricoes, por CPF) - navegador visivel por padrao, acao com
// consequencia real. aceita uma lista de cpfs, processados um por vez.
router.post('/verificar-motorista', (req, res) => {
  try {
    const { cpfs, tiposConsulta, esperaStatusSegundos, headless } = req.body || {};
    if (!Array.isArray(cpfs) || cpfs.length === 0) {
      return res.status(400).json({ ok: false, error: 'Informe ao menos um CPF' });
    }
    const segundos = Number(esperaStatusSegundos);
    const opts = { cpfs, tiposConsulta, headless: Boolean(headless) };
    if (Number.isFinite(segundos) && segundos > 0) opts.esperaStatusMs = segundos * 1000;
    const result = motoristaVerificacao.iniciarVerificacao(opts);
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/verificar-motorista/status', (req, res) => {
  res.json(motoristaVerificacao.getStatus());
});

router.get('/verificar-motorista/baixar-excel', (req, res) => {
  try {
    const arquivo = motoristaVerificacao.gerarPlanilhaUltimoResultado();
    if (!arquivo) return res.status(400).json({ ok: false, error: 'Nenhum relatório de motorista pra baixar ainda' });
    res.download(arquivo, 'Verificacao Cadastral - Motorista.xlsx');
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// dispara a verificacao de veiculos no Ravex (consulta cadastral, por
// placa) - navegador visivel por padrao, acao com consequencia real. aceita
// uma lista de placas, processadas uma por vez.
router.post('/verificar-veiculo', (req, res) => {
  try {
    const { placas, esperaStatusSegundos, headless } = req.body || {};
    if (!Array.isArray(placas) || placas.length === 0) {
      return res.status(400).json({ ok: false, error: 'Informe ao menos uma placa' });
    }
    const segundos = Number(esperaStatusSegundos);
    const opts = { placas, headless: Boolean(headless) };
    if (Number.isFinite(segundos) && segundos > 0) opts.esperaStatusMs = segundos * 1000;
    const result = veiculoVerificacao.iniciarVerificacao(opts);
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/verificar-veiculo/status', (req, res) => {
  res.json(veiculoVerificacao.getStatus());
});

router.get('/verificar-veiculo/baixar-excel', (req, res) => {
  try {
    const arquivo = veiculoVerificacao.gerarPlanilhaUltimoResultado();
    if (!arquivo) return res.status(400).json({ ok: false, error: 'Nenhum relatório de veículo pra baixar ainda' });
    res.download(arquivo, 'Verificacao Cadastral - Veiculo.xlsx');
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// cores e categorizacao de status (quais textos contam como verde/vermelho) -
// tudo isso fica salvo, entao so precisa configurar uma vez
router.post('/config-cores', (req, res) => {
  try {
    const { statusVerde, statusVermelho, coresStatus } = req.body || {};
    const atual = statusDiario.readConfig() || {};
    statusDiario.writeConfig({
      ...atual,
      statusVerde: Array.isArray(statusVerde) ? statusVerde : atual.statusVerde || [],
      statusVermelho: Array.isArray(statusVermelho) ? statusVermelho : atual.statusVermelho || [],
      coresStatus: { ...(atual.coresStatus || {}), ...(coresStatus || {}) },
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// dispara a tentativa de ativar as placas no Trafegus - navegador visivel
// por padrao (o front manda headless:true se o usuario preferir esconder)
router.post('/trafegus/ativar', (req, res) => {
  try {
    const { placas, headless, esperaPlacaSegundos } = req.body || {};
    if (!Array.isArray(placas) || placas.length === 0) {
      return res.status(400).json({ ok: false, error: 'Informe ao menos uma placa' });
    }
    const segundos = Number(esperaPlacaSegundos);
    const opts = { headless: Boolean(headless) };
    if (Number.isFinite(segundos) && segundos > 0) opts.esperaPlacaMs = segundos * 1000;
    const result = trafegusAtivacao.iniciarAtivacao(placas, opts);
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/trafegus/status', (req, res) => {
  res.json(trafegusAtivacao.getStatus());
});

module.exports = router;
