# TheWavly MCP server in a container, for MCP directories (such as Glama) that build a server and inspect its tools.
# It speaks MCP over stdio, so run it with -i:
#
#   docker build -t thewavly-mcp .
#   docker run -i --rm thewavly-mcp                                   # sandbox: no account, nothing recorded
#   docker run -i --rm -e WAVLY_API_KEY=sk_test_… thewavly-mcp       # the hosted service, free test mode
#
# Set WAVLY_MODE=watch to run beside a live agent without blocking anything.
FROM node:22-alpine
WORKDIR /app
COPY package.json LICENSE NOTICE ./
COPY sdk/mcp ./sdk/mcp
USER node
ENTRYPOINT ["node", "sdk/mcp/server.mjs"]
