# Optional container image for third-party self-hosters.
# First-class deployment is plain Node 22 + systemd on Debian/Ubuntu LXC (see deploy/README.md).

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV MEETREC_PROXY_LISTEN_HOST=0.0.0.0
ENV MEETREC_PROXY_LISTEN_PORT=8787
ENV MEETREC_PROXY_DATA_DIR=/var/lib/meetrec-proxy

RUN mkdir -p /var/lib/meetrec-proxy && chown -R node:node /var/lib/meetrec-proxy
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist

USER node
EXPOSE 8787
VOLUME ["/var/lib/meetrec-proxy"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MEETREC_PROXY_LISTEN_PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
