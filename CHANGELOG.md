# Changelog

Changes to the open packages: `@thewavly/sdk`, `@thewavly/mcp`, `@thewavly/verify`, `@thewavly/guard` and `@thewavly/merchant` on npm, `thewavly` on PyPI, and `io.github.rudraswami/wavly` on the MCP Registry.

## 0.4.1

- TypeScript types for `@thewavly/sdk` and `@thewavly/guard`. A strict TypeScript project, such as a Next.js or Vercel AI SDK app, could not import either package before (TS7016, no declaration file). `guardFunction` keeps the wrapped function's argument and result types, and returns the result or a refusal (`{ ordered: false, decision, message }`).
- The MCP server says it is in sandbox mode only when it really runs the local sandbox.
- The MCP Registry entry now points at the `@thewavly/mcp` npm package. The Claude Desktop bundle for 0.4.0 stays on the GitHub release `mcpb-0.4.0`.
- Published from GitHub Actions through npm trusted publishing, with provenance, instead of a long-lived npm token.
- No change to the Python package's behaviour; its version moves to 0.4.1 with the others.

## 0.4.0

Released 25 December 2026. The first release of all five npm packages, the Python package and the MCP Registry entry from this repository.
