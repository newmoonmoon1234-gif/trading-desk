FROM node:22-bookworm-slim

WORKDIR /app/scanner

COPY scanner/package.json scanner/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY scanner/ ./

ENV NODE_ENV=production
ENV ADAPTER_HOST=0.0.0.0
ENV ADAPTER_PORT=8787

EXPOSE 8787

# Run the existing scanner in watch mode. Credentials are injected by the
# ScannerContainer Durable Object from Worker secrets; no .env or key file is baked in.
CMD ["node", "index.mjs", "--watch"]
