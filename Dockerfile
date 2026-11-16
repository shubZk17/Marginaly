# One image for every Marginly service; docker-compose.yml picks the command per service.
FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/collector/package.json apps/collector/
COPY apps/gateway/package.json apps/gateway/
COPY apps/worker/package.json apps/worker/
COPY packages/shared/package.json packages/shared/
COPY packages/sdk-js/package.json packages/sdk-js/
RUN npm ci

FROM deps AS app
COPY . .
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w @marginly/web
USER node
EXPOSE 3000 4001 4002 4003
CMD ["npm", "run", "start", "-w", "@marginly/web"]
