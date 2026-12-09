FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

# The embedding service only needs tsx, the model runtime, and two leaf modules
# (`lib/logger`, `lib/load-env`). It gets its own target so a deploy does not pay
# for a Next build and a Prisma client it never runs. Copying `lib` and
# `services` only is deliberate: if the service ever reaches outside them, it
# fails here instead of shipping a container that half-works.
FROM base AS embeddings
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY lib ./lib
COPY services ./services
ENV NODE_ENV=production
CMD ["npm", "run", "embeddings"]

# The default target, and what `web` and `worker` build from.
FROM base AS app
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci
COPY . .
RUN npx prisma generate && npm run build
ENV NODE_ENV=production
EXPOSE 3000
CMD ["npm", "start"]
