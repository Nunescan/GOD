@echo off
REM Rode este arquivo UMA VEZ pra ligar o painel ao Outlook deste PC
REM (abrir rascunho de e-mail, buscar anexo e buscar e-mails).
cd /d "%~dp0..\outlook"

echo === Criando ambiente Python isolado (outlook\venv)... ===
python -m venv venv
if errorlevel 1 goto erro

echo.
echo === Instalando dependencias... ===
call venv\Scripts\python.exe -m pip install --upgrade pip -q
call venv\Scripts\python.exe -m pip install -r requirements.txt -q
if errorlevel 1 goto erro

echo.
echo Pronto! O painel ja consegue usar o Outlook.
pause
exit /b 0

:erro
echo.
echo Algo deu errado na instalacao. Veja a mensagem de erro acima.
pause
exit /b 1
