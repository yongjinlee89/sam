# Hugging Face Spaces (Docker SDK)
FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# node:20-alpine 의 기본 유저 node 는 uid 1000 (HF Spaces 권장 실행 유저)
USER node

ENV NODE_ENV=production
ENV PORT=7860
EXPOSE 7860

CMD ["node", "server/server.js"]
