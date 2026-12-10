FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.337 tsx@4.21.0
WORKDIR /app/site
RUN npm init -y >/dev/null && npm pkg set type=module && npm install --no-audit --no-fund rmapi-js@14.4.3 @resvg/resvg-js@2.6.2
COPY app/lib/remarkable/editor.ts app/lib/remarkable/sticky.ts app/lib/remarkable/detect.ts app/lib/remarkable/font-ems-readability.json app/lib/remarkable/
COPY scripts/remarkable-ask.mts scripts/
ENV RM_CONFIG_DIR=/data RM_STATE_FILE=/data/ask-state.json NODE_ENV=production
CMD ["tsx", "scripts/remarkable-ask.mts"]
