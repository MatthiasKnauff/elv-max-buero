FROM node:22-alpine
ENV NODE_ENV=production TZ=Europe/Berlin DATEN=/daten PORT=8080
RUN apk add --no-cache tzdata
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
RUN mkdir -p /daten && chown node:node /daten
USER node
EXPOSE 8080
VOLUME ["/daten"]
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- "http://127.0.0.1:${PORT}/gesund" || exit 1
CMD ["node", "server/index.js"]
