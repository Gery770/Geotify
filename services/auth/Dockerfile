# auth-service image. Build from the services/ folder so the shared code is included:
#   docker build -f services/auth/Dockerfile -t geotify/auth:1.0 services
#   (or inside Minikube: minikube image build -t geotify/auth:1.0 -f auth/Dockerfile services)
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY common ./common
COPY auth ./auth
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "auth/index.js"]
