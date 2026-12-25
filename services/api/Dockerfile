FROM node:22.22.2-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22.22.2-alpine
WORKDIR /app
# git powers the Code category's version-control work inside session workspaces.
RUN apk add --no-cache curl git
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
# Sandy persona + any other runtime config. Read by lib/voice/persona.ts
# at first request; operator can override the file path via the
# SANDY_PERSONA_FILE env var without rebuilding.
COPY config ./config
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "dist/index.js"]
