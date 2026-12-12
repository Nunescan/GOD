# A versao desta imagem precisa ser a MESMA do pacote "playwright" no
# package-lock.json: o Chromium ja vem instalado nela. Ao atualizar um, atualize
# o outro (npm ls playwright mostra a versao).
FROM mcr.microsoft.com/playwright:v1.61.1-noble

# xvfb = tela virtual: a alocacao no Ravex abre o navegador em modo visivel
# tini = repassa o sinal de desligar e recolhe processos do Chromium
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini xvfb xauth \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p config data/cache data/downloads data/status-diario \
  && chown -R pwuser:pwuser config data

# TZ: os horarios do robo e do envio automatico sao no fuso do servidor
# IGNORE_SSL_ERRORS=false: fora da rede da empresa nao tem antivirus trocando
# certificado, entao a conexao com o Ravex e conferida de verdade
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    TZ=America/Sao_Paulo \
    RAVEX_HEADLESS=true \
    IGNORE_SSL_ERRORS=false \
    CONFIG_FILE=/app/config/config.json

USER pwuser
EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/login.html').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["tini", "-g", "--"]
CMD ["xvfb-run", "-a", "--server-args=-screen 0 1920x1080x24", "node", "server/index.js"]
