const { spawn } = require('child_process');

// Abre a caixa de dialogo nativa do Windows (Explorer) pra escolher um
// arquivo ou uma pasta, via PowerShell + Windows Forms. So funciona numa
// sessao de desktop interativa (que e sempre o caso aqui: e o proprio PC do
// usuario que roda o servidor).
function runPowerShell(script) {
  return new Promise((resolve, reject) => {
    // sem isso, o Windows PowerShell 5.1 escreve o stdout no codepage do
    // console (ex: cp1252) em vez de UTF-8 - qualquer caminho com acento
    // (comum em nomes de arquivo em portugues) chegava corrompido no Node
    // ("Cópia" virava "C?pia"), fazendo o arquivo escolhido "sumir" depois
    const scriptComEncodingUtf8 = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${script}`;
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', scriptComEncodingUtf8]);
    const outChunks = [];
    let err = '';
    ps.stdout.on('data', (d) => { outChunks.push(d); });
    ps.stderr.on('data', (d) => { err += d.toString(); });
    ps.on('error', reject);
    ps.on('close', (code) => {
      const out = Buffer.concat(outChunks).toString('utf-8');
      if (code !== 0 && err) return reject(new Error(err.trim()));
      resolve(out.trim());
    });
  });
}

async function pickFile(initialDir) {
  const script = `
    Add-Type -AssemblyName System.Windows.Forms | Out-Null
    $f = New-Object System.Windows.Forms.OpenFileDialog
    $f.Title = 'Selecione um arquivo'
    $f.Filter = 'Todos os arquivos (*.*)|*.*'
    ${initialDir ? `$f.InitialDirectory = '${String(initialDir).replace(/'/g, "''")}'` : ''}
    if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.FileName }
  `;
  const result = await runPowerShell(script);
  return result || null;
}

async function pickFolder() {
  const script = `
    Add-Type -AssemblyName System.Windows.Forms | Out-Null
    $f = New-Object System.Windows.Forms.FolderBrowserDialog
    $f.Description = 'Selecione uma pasta'
    if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }
  `;
  const result = await runPowerShell(script);
  return result || null;
}

module.exports = { pickFile, pickFolder };
