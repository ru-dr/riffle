# app: the dashboard (Next.js standalone server, app-dashboard) and the installation worker
# (dist/worker.mjs, app-github) in one image. Build from this folder:
#
#   docker build -t riffle-app services/app        (CI: .github/workflows/images.yml)
#
# Dashboard: the default command (node server.js, port 3000). Worker: args ["worker.mjs"].

FROM node:22-bookworm-slim AS build
RUN npm install -g bun@1.3.14
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN bun run build

# Pinned by tag; distroless has no shell or package manager and runs node as its entrypoint.
FROM gcr.io/distroless/nodejs22-debian12:nonroot
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 HOME=/tmp
COPY --from=build /src/.next/standalone ./
COPY --from=build /src/.next/static ./.next/static
COPY --from=build /src/dist/worker.mjs ./worker.mjs
# Numeric, so Kubernetes' runAsNonRoot can check it (the distroless nonroot user).
USER 65532:65532
EXPOSE 3000
CMD ["server.js"]
