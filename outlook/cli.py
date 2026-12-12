"""
Ponte entre o painel e o Outlook instalado no Windows (via pywin32), chamada
por server/services/outlookRunner.js. Cada comando imprime o progresso no
stdout/stderr (capturado ao vivo pelo painel) e termina com uma linha
"RESULT:{...json...}" pro painel conseguir ler o resultado estruturado sem
precisar analisar o log inteiro.

Comandos: buscar-anexo, buscar-emails, enviar-email
"""
import argparse
import json
import sys
from pathlib import Path

# quando o stdout nao e um console de verdade (ex: chamado pelo Node como
# processo filho), o Windows usa cp1252 por padrao, que nao aceita emoji -
# e o codigo inteiro usa emoji em print(). Forca UTF-8 pra nao quebrar.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        _stream.reconfigure(encoding='utf-8', errors='replace')

RAIZ = Path(__file__).parent
sys.path.insert(0, str(RAIZ))


def _print_result(data):
    print("RESULT:" + json.dumps(data, ensure_ascii=False, default=str))


def cmd_buscar_anexo(args):
    """Acha o e-mail mais recente de uma pasta (com filtro opcional de
    assunto) que tenha uma planilha em anexo, e salva esse anexo num caminho
    escolhido. Usado pela verificação diária de cabotagem."""
    from outlook_client import OutlookScanner, encontrar_pasta

    print("Conectando ao Outlook...")
    scanner = OutlookScanner()
    if not scanner.conectar_outlook():
        print("ERRO: não foi possível conectar ao Outlook. Verifique se ele está instalado e aberto.")
        return 1

    pasta = encontrar_pasta(args.pasta, scanner)
    if not pasta:
        print(f"Pasta não encontrada: {args.pasta}")
        return 1

    itens = pasta.Items
    try:
        itens.Sort("[ReceivedTime]", True)
    except Exception as e:
        print(f"Aviso: não foi possível ordenar por data: {e}")

    total = itens.Count
    print(f"{total} item(ns) na pasta '{args.pasta}'")

    palavra = (args.assunto or "").strip().lower()
    encontrado = None
    for i in range(1, total + 1):
        try:
            item = itens.Item(i)
            if not (hasattr(item, 'Class') and item.Class == 43):
                continue
            if palavra and palavra not in str(item.Subject or "").lower():
                continue
            if not (hasattr(item, 'Attachments') and item.Attachments.Count > 0):
                continue

            for j in range(1, item.Attachments.Count + 1):
                anexo = item.Attachments.Item(j)
                nome = anexo.FileName
                if Path(nome).suffix.lower() in ('.xlsx', '.xls'):
                    encontrado = (item, anexo, nome)
                    break

            if encontrado:
                break
        except Exception:
            continue

    if not encontrado:
        filtro = f" (assunto contendo \"{args.assunto}\")" if args.assunto else ""
        print(f"Nenhum e-mail com planilha em anexo encontrado{filtro}.")
        return 1

    item, anexo, nome_original = encontrado
    destino = Path(args.destino)
    destino.parent.mkdir(parents=True, exist_ok=True)
    anexo.SaveAsFile(str(destino))

    assunto = str(item.Subject or "")
    recebido = ""
    try:
        recebido = item.ReceivedTime.strftime("%Y-%m-%d %H:%M")
    except Exception:
        pass

    print(f"Anexo salvo: {destino}")
    _print_result({
        "tipo": "buscarAnexo",
        "assunto": assunto,
        "recebidoEm": recebido,
        "arquivoOriginal": nome_original,
        "destino": str(destino),
    })
    return 0


def cmd_buscar_emails(args):
    """Busca e-mails numa pasta cujo assunto/corpo contenha alguma das
    palavras-chave (separadas por virgula), devolvendo assunto/remetente/data."""
    from outlook_client import OutlookScanner, encontrar_pasta

    print("Conectando ao Outlook...")
    scanner = OutlookScanner()
    if not scanner.conectar_outlook():
        print("ERRO: não foi possível conectar ao Outlook. Verifique se ele está instalado e aberto.")
        return 1

    pasta = encontrar_pasta(args.pasta, scanner)
    if not pasta:
        print(f"Pasta não encontrada: {args.pasta}")
        return 1

    itens = pasta.Items
    try:
        itens.Sort("[ReceivedTime]", True)
    except Exception as e:
        print(f"Aviso: não foi possível ordenar por data: {e}")

    total = itens.Count
    print(f"{total} item(ns) na pasta '{args.pasta}'")

    palavras = [p.strip().lower() for p in (args.palavras or "").split(",") if p.strip()]
    limite = args.limite or 50

    resultados = []
    for i in range(1, total + 1):
        if len(resultados) >= limite:
            break
        try:
            item = itens.Item(i)
            if not (hasattr(item, 'Class') and item.Class == 43):
                continue

            assunto = str(item.Subject or "")
            corpo = ""
            try:
                corpo = str(item.Body or "")
            except Exception:
                pass

            texto = f"{assunto} {corpo}".lower()
            if palavras and not any(p in texto for p in palavras):
                continue

            recebido = ""
            try:
                recebido = item.ReceivedTime.strftime("%Y-%m-%d %H:%M")
            except Exception:
                pass

            resultados.append({
                "assunto": assunto,
                "remetente": str(getattr(item, 'SenderName', '') or ''),
                "recebidoEm": recebido,
                "temAnexo": bool(hasattr(item, 'Attachments') and item.Attachments.Count > 0),
            })
        except Exception:
            continue

    print(f"{len(resultados)} e-mail(s) encontrado(s)")
    _print_result({"tipo": "buscarEmails", "emails": resultados})
    return 0


def cmd_enviar_email(args):
    """Por padrao, abre um rascunho de e-mail no Outlook, com o anexo ja
    anexado, pronto pra voce revisar e clicar em Enviar - nao envia sozinho de
    proposito. Com --auto (usado so pelo envio automatico agendado do Status
    Diario, que o usuario liga explicitamente numa tela de configuracao),
    manda de verdade sem abrir janela nenhuma."""
    import pythoncom
    import win32com.client

    pythoncom.CoInitialize()
    try:
        outlook = win32com.client.Dispatch("Outlook.Application")
    except Exception as e:
        print(f"ERRO: não foi possível abrir o Outlook: {e}")
        return 1

    mail = outlook.CreateItem(0)  # 0 = olMailItem
    if args.para:
        mail.To = args.para
    assunto = args.assunto or ""
    mail.Subject = assunto

    if args.corpo_html_arquivo:
        conteudo_html = Path(args.corpo_html_arquivo).read_text(encoding="utf-8")
        mail.HTMLBody = conteudo_html
    else:
        mail.Body = args.corpo or ""

    for anexo in (args.anexo or []):
        caminho_anexo = Path(anexo)
        if not caminho_anexo.exists():
            print(f"Aviso: anexo não encontrado ({caminho_anexo}), pulando esse.")
        else:
            mail.Attachments.Add(str(caminho_anexo))

    if args.auto:
        if not args.para:
            print("ERRO: envio automático precisa de pelo menos um destinatário (--para).")
            return 1
        destinatarios = args.para
        mail.Send()
        print(f"E-mail enviado automaticamente para: {destinatarios}")
    else:
        mail.Display()  # so ABRE a janela - quem envia e voce
        print("Rascunho aberto no Outlook. Revise e clique em Enviar por lá.")

    _print_result({"tipo": "enviarEmail", "assunto": assunto, "automatico": bool(args.auto)})
    return 0


def main():
    parser = argparse.ArgumentParser(description="Ponte entre o painel e o Outlook do Windows")
    sub = parser.add_subparsers(dest="comando", required=True)

    p_anexo = sub.add_parser("buscar-anexo", help="Salva o anexo de planilha do e-mail mais recente de uma pasta")
    p_anexo.add_argument("--pasta", required=True)
    p_anexo.add_argument("--assunto", help="Filtro opcional: só considera e-mails com essa palavra no assunto")
    p_anexo.add_argument("--destino", required=True)
    p_anexo.set_defaults(func=cmd_buscar_anexo)

    p_emails = sub.add_parser("buscar-emails", help="Busca e-mails numa pasta por palavra-chave")
    p_emails.add_argument("--pasta", required=True)
    p_emails.add_argument("--palavras", help="Palavras-chave separadas por vírgula (assunto ou corpo)")
    p_emails.add_argument("--limite", type=int, default=50)
    p_emails.set_defaults(func=cmd_buscar_emails)

    p_envio = sub.add_parser("enviar-email", help="Abre um rascunho no Outlook com anexo, pronto pra revisar e enviar")
    p_envio.add_argument("--para", help="Destinatário (opcional, pode preencher na hora)")
    p_envio.add_argument("--assunto")
    p_envio.add_argument("--corpo")
    p_envio.add_argument("--corpo-html-arquivo", help="Caminho de um arquivo .html cujo conteudo vira o corpo formatado do e-mail (tem prioridade sobre --corpo)")
    p_envio.add_argument("--anexo", action="append", help="Caminho do arquivo a anexar (repita a flag pra anexar mais de um)")
    p_envio.add_argument("--auto", action="store_true", help="Envia direto (mail.Send), sem abrir janela pra revisar - use com cuidado")
    p_envio.set_defaults(func=cmd_enviar_email)

    args = parser.parse_args()
    sys.exit(args.func(args))


if __name__ == "__main__":
    main()
