// "aaaa-mm-dd" no fuso LOCAL. toISOString() usa UTC: no Brasil, depois das 21h
// ele ja devolve o dia seguinte - e um controle de "ja rodou hoje" feito com
// ele dispara de novo a noite.
function hojeLocal(data = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${data.getFullYear()}-${pad(data.getMonth() + 1)}-${pad(data.getDate())}`;
}

const HORARIO_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

// true se o horario "HH:MM" de hoje ja chegou
function jaPassouDoHorario(horario, agora = new Date()) {
  if (!HORARIO_REGEX.test(horario || '')) return false;
  const [h, m] = horario.split(':').map(Number);
  return agora.getHours() * 60 + agora.getMinutes() >= h * 60 + m;
}

module.exports = { hojeLocal, jaPassouDoHorario, HORARIO_REGEX };
