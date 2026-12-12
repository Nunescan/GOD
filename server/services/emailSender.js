const path = require('path');
const nodemailer = require('nodemailer');
const outlookRunner = require('./outlookRunner');
const { separarEmails } = require('./config');

// Dois caminhos de envio:
//  - SMTP, se SMTP_HOST estiver no ambiente: envia direto (unico que funciona
//    fora do Windows, ex: Docker/nuvem).
//  - Outlook do Windows, sem SMTP: abre o rascunho pra revisar (ou envia sem
//    janela, so no envio automatico agendado).

function smtpConfigurado() {
  return Boolean((process.env.SMTP_HOST || '').trim());
}

function criarTransporte() {
  const porta = parseInt(process.env.SMTP_PORT || '587', 10);
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST.trim(),
    port: porta,
    secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : porta === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 60000,
  });
}

/**
 * Devolve { ok, via: 'smtp'|'outlook', error? } ja com o resultado REAL (espera
 * o Outlook responder, em vez de dizer "rascunho aberto" antes de saber).
 */
async function enviar({ para, assunto, html, anexos = [], automatico = false }) {
  const destinatarios = separarEmails(para);

  if (smtpConfigurado()) {
    if (destinatarios.length === 0) return { ok: false, via: 'smtp', error: 'Informe pelo menos um destinatário' };
    try {
      await criarTransporte().sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: destinatarios,
        subject: assunto,
        html,
        attachments: anexos.filter(Boolean).map((arquivo) => ({ filename: path.basename(arquivo), path: arquivo })),
      });
      return { ok: true, via: 'smtp' };
    } catch (err) {
      return { ok: false, via: 'smtp', error: `Falha no envio por SMTP: ${err.message}` };
    }
  }

  const inicio = outlookRunner.enviarEmail({ para: destinatarios.join('; '), assunto, html, anexos, automatico });
  if (!inicio.ok) return { ...inicio, via: 'outlook' };
  const status = await outlookRunner.esperarTerminar();
  if (status.lastExitCode === 0) return { ok: true, via: 'outlook' };
  const erro = status.log.map((l) => l.message).reverse().find((m) => /erro/i.test(m) && !/^Encerrado/.test(m));
  return { ok: false, via: 'outlook', error: erro || 'O Outlook não conseguiu criar o e-mail (veja a aba Log)' };
}

module.exports = { enviar, smtpConfigurado };
