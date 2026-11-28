FROM node:22-alpine AS base
WORKDIR /app
# Both targets run as the non-root "app" user so the shared docgen_data volume
# (the sqlite schema cache) is always owned by the same user, whether it was
# created by the dev or the prod container.
RUN addgroup -S app && adduser -S app -G app

# Dev target: source is bind-mounted by services/docgen/docker-compose.dev.yml
FROM base AS dev
COPY package*.json ./
RUN npm install && chown -R app:app /app
COPY . .
EXPOSE 3000
USER app
CMD ["npm", "run", "dev"]

# Prod target: tsx runs the TypeScript directly (it is a runtime dependency).
FROM base AS runner
ENV NODE_ENV=production
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force && chown -R app:app /app
COPY --chown=app:app . .
# The sqlite schema cache lives in /app/data (named volume docgen_data).
RUN mkdir -p /app/data && chown app:app /app/data
USER app
EXPOSE 3000
CMD ["npm", "start"]
