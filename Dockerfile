FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js backend-wrapper.js mcp-instructions.md ./

USER 1000
EXPOSE 3000

CMD ["node", "server.js"]
