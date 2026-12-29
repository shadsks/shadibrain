# Token-Saver Compression Engine & MCP One-Owner Router

- **Token-Saver (`compress/core.py`)**: Zero-dependency Python CLI output compressor preserving 100% of test failure lines and stack traces while collapsing passing noise, redacting secrets, and guarding binary streams.
- **MCP One-Owner Router (`src/mcp/mcp-router.js`, `src/mcp/mcp-routing.json`)**: Enforces one MCP server per capability (`blood-browser` for browser, `context-mode` for exec/web, `ast-grep` for AST, `serena` for LSP, `jcodemunch` for symbols, `shadibrain-boosters` for 25 zero-token tools) to eliminate duplicate tool-schema token bloat.
