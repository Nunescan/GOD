import pythoncom
import win32com.client


class OutlookScanner:
    def __init__(self):
        self.outlook = None
        self.namespace = None

    def conectar_outlook(self):
        """Conecta ao Outlook instalado no Windows"""
        try:
            pythoncom.CoInitialize()
            self.outlook = win32com.client.Dispatch("Outlook.Application")
            self.namespace = self.outlook.GetNamespace("MAPI")
            print("✅ Conectado ao Outlook")
            return True
        except Exception as e:
            print(f"❌ Erro ao conectar: {e}")
            return False


def encontrar_pasta(nome_pasta, scanner, pasta_raiz=None):
    """Acha uma pasta do Outlook pelo nome (busca recursiva)."""
    if scanner.namespace is None:
        return None

    if pasta_raiz is None:
        pasta_raiz = scanner.namespace.Folders

    try:
        for i in range(1, pasta_raiz.Count + 1):
            try:
                pasta = pasta_raiz.Item(i)

                if pasta.Name.strip().lower() == nome_pasta.strip().lower():
                    return pasta

                if pasta.Folders.Count > 0:
                    resultado = encontrar_pasta(nome_pasta, scanner, pasta.Folders)
                    if resultado:
                        return resultado
            except Exception:
                continue
    except Exception as e:
        print(f"❌ Erro na busca de pasta: {e}")

    return None
