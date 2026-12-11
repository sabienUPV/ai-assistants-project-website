ARG NODE_VERSION=26
FROM node:${NODE_VERSION}-slim

ENV NPM_CONFIG_CACHE=/tmp/.npm
WORKDIR /app
COPY package*.json ./
COPY packages/core/package*.json ./packages/core/
COPY packages/web/package*.json ./packages/web/
COPY packages/admin/package*.json ./packages/admin/
RUN npm ci && mkdir -p packages/core/node_modules packages/web/node_modules packages/admin/node_modules
COPY . .

ENTRYPOINT ["npm", "run", "translate", "--"]
