# syntax=docker/dockerfile:1

# ---- Stage 1: compile TypeScript ----
FROM node:22-slim AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# ---- Stage 2: production image ----
FROM node:22-slim
WORKDIR /app

# Native build deps for sodium-native and @discordjs/opus.
# These must stay in the image because node_modules contain compiled .node files.
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    python3 \
    libtool \
    && rm -rf /var/lib/apt/lists/*

# Install production deps — this compiles native modules for the current arch
COPY package*.json ./
RUN npm ci --omit=dev

# Copy compiled JS from the builder stage
COPY --from=builder /app/dist ./dist

RUN mkdir -p recordings

VOLUME ["/app/recordings"]
ENV NODE_ENV=production

CMD ["node", "dist/index.js"]
