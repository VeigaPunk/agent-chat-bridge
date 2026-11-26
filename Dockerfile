# Chat bridge between WhatsApp or Telegram and the Claude API.
#
# Settings (Claude API key, channel tokens, DATA_DIR) come from the environment.
# Pass them with `--env-file .env`; .env is deliberately not copied into the
# image, so the image never contains a secret.
FROM node:24-slim

WORKDIR /app

# No build step and no `npm install`: the project has no runtime dependencies
# and Node 24 runs the .ts files directly.
COPY package.json ./
COPY src ./src

# Create the data directory up front so a fresh named volume mounted here
# starts out owned by the non-root user instead of root.
RUN mkdir /app/data && chown node:node /app/data

# The official image ships a built-in non-root `node` user (uid 1000).
USER node

# DATA_DIR defaults to ./data, which resolves to /app/data from WORKDIR.
VOLUME /app/data

# Exec form so SIGTERM from `docker stop` reaches Node directly and it can exit 0.
CMD ["node", "src/main.ts"]
