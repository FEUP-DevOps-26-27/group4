FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js log-publisher.js ./
USER node
EXPOSE 8080
CMD ["node", "server.js"]
