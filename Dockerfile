# syntax=docker/dockerfile:1

# Build stage
FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS builder

WORKDIR /app

# Toolchain for native node modules that have no prebuilt binary for the target
# arch (notably tree-sitter-python from the gt translation tooling, and
# better-sqlite3 used by sqlite mode). Required for the linux/arm64 multi-arch
# build, where these compile from source via node-gyp.
RUN apk add --no-cache python3 make g++

# Install exactly the dependency graph committed in package-lock.json.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Copy source files
COPY . .

# Build application
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build:ci

# Give the upgrade smoke test the migration target for this image.
RUN node --input-type=module -e 'import { MIGRATIONS } from "./lib/db/sqlite-migrations.ts"; process.stdout.write(String(Math.max(...MIGRATIONS.map(migration => migration.version))));' > /app/sqlite-schema-version

# Production stage
FROM node:26.14.0-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# The production container runs the standalone server directly and does not
# need npm. Remove the package manager and its bundled dependencies from the
# runtime image to reduce attack surface and avoid shipping vulnerable tools.
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx

# Create non-root user
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Empty named volumes inherit this directory's ownership on container creation.
RUN mkdir -p /data/logs && chmod 0750 /data/logs && chown -R nextjs:nodejs /data

# Copy built application
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder /app/sqlite-schema-version ./sqlite-schema-version

# Copy Supabase migrations (for reference)
COPY --from=builder /app/supabase ./supabase

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

CMD ["node", "server.js"]
