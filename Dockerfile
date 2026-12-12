FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.ts world.ts brain.ts ./
USER node
CMD ["npm", "start"]
