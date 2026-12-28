# The agent's side of the fence. Any harness can take the place of Claude Code in the last stage.
FROM node:22-slim AS fence
COPY enter.mjs connect.mjs /opt/fence/
ENV HOME=/home/agent
WORKDIR /work
ENTRYPOINT ["node", "/opt/fence/enter.mjs"]

FROM fence AS claude
RUN npm install --global @anthropic-ai/claude-code && npm cache clean --force
# Updates and statistics go to hosts that cannot be reached from here.
ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
CMD ["claude", "--mcp-config", "/run/constructor/mcp.json", "--strict-mcp-config"]
