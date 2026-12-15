# Imagen única para DigitalOcean App Platform: Nest (Node 22) + lector de certificados (Python 3.13).
# Nest enciende el lector solo al arrancar (src/common/extractor/extractor-launcher.ts) en 127.0.0.1:8001,
# así que el lector no queda expuesto a internet y se reinicia junto con Nest en cada deploy.

FROM node:22-bookworm-slim AS node

FROM python:3.13-slim-bookworm

# Node 22 y npm copiados de la imagen oficial (misma base Debian bookworm)
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# openssl: Prisma. libgl1 y libglib2.0-0: OpenCV, que usa el OCR (rapidocr).
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates libgl1 libglib2.0-0 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Lector de certificados: venv en extractor/.venv, la ruta que busca el launcher en Linux
COPY extractor/requirements.txt extractor/requirements.txt
RUN python -m venv extractor/.venv \
 && extractor/.venv/bin/pip install --no-cache-dir -r extractor/requirements.txt

# prisma.config.ts exige DATABASE_URL incluso para generar el cliente; en el build basta una URL ficticia.
# En ejecución se usa la DATABASE_URL real de las variables del componente.
ARG BUILD_DATABASE_URL=postgresql://build:build@localhost:5432/build

COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN DATABASE_URL=$BUILD_DATABASE_URL npm ci

COPY . .
RUN DATABASE_URL=$BUILD_DATABASE_URL npx prisma generate \
 && DATABASE_URL=$BUILD_DATABASE_URL npm run build

ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "dist/src/main.js"]
