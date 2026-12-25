FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS package-manager
WORKDIR /app
# Fetch one exact public package-manager tarball; bootstrap offline against its
# independently verified registry integrity. No host package store or credentials.
RUN npm pack --ignore-scripts --pack-destination /tmp pnpm@11.25.0 \
    && printf '%s  %s\n' 5cde925b4f075f725eb71fbae18a42ffe784524789f19b61c731cb8721ec28aaee160e01a8d5af4fedb2a42cdbf300efe23db356b0d4a17b4d63e11f8ab7c956 /tmp/pnpm-11.25.0.tgz | sha512sum -c -
RUN --network=none npm install --global --offline /tmp/pnpm-11.25.0.tgz \
    && test "$(pnpm --version)" = "11.25.0"
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

# Build, lint/test and compilation require the complete frozen graph.
FROM package-manager AS dependencies
RUN pnpm fetch --frozen-lockfile --ignore-scripts
RUN --network=none pnpm install --offline --frozen-lockfile

# Start from the clean package-manager stage, not the complete build install.
# Fetch only production dependencies into this stage's own store, then run
# exactly the admitted lifecycle scripts offline on the same Linux/Node base.
FROM package-manager AS production-dependencies
RUN pnpm fetch --prod --frozen-lockfile --ignore-scripts
RUN --network=none pnpm install --prod --offline --frozen-lockfile
RUN test -f node_modules/drizzle-kit/package.json \
    && test -f node_modules/typescript/package.json

FROM dependencies AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/.next ./.next
# next start loads the actual config at runtime; build metadata alone is insufficient.
COPY --from=build --chown=node:node /app/package.json /app/drizzle.config.ts /app/tsconfig.json /app/next.config.ts ./
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/worker ./worker
COPY --from=build --chown=node:node /app/lib ./lib
COPY --from=build --chown=node:node /app/db ./db
COPY --from=build --chown=node:node /app/drizzle ./drizzle
USER node
# Verify actual traced files, symlink/peer targets and native dependency admission.
# The build-stage verification script is mounted read-only and not shipped.
RUN --network=none --mount=type=bind,from=build,source=/app/scripts/verify-runtime-dependencies.mjs,target=/tmp/verify-runtime-dependencies.mjs,ro node /tmp/verify-runtime-dependencies.mjs
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0"]
