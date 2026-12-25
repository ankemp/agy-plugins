import fs from 'node:fs/promises';

export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * Tool `_meta` marking a tool as visible only to the MCP App UI (hidden from the model).
 */
export const APP_ONLY_META = Object.freeze({
  ui: Object.freeze({ visibility: Object.freeze(['app']) }),
});

/**
 * Build `_meta` linking an MCP tool to a `ui://` resource and Antigravity entrypoints.
 * @param {string} resourceUri
 * @param {Array<{ type: 'aux_pane' | 'global' | string, title: string }>} entrypoints
 */
export function createEntrypointMeta(resourceUri, entrypoints = []) {
  return {
    ui: { resourceUri },
    'com.google.antigravity/ui': {
      entrypoints,
    },
  };
}

/**
 * Register a single-file MCP App HTML resource backed by dynamic disk read.
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {{
 *   name: string,
 *   uri: string,
 *   title: string,
 *   description: string,
 *   resolveHtmlPath: () => string,
 *   prefersBorder?: boolean,
 * }} opts
 */
export function registerSingleFileUiResource(
  server,
  { name, uri, title, description, resolveHtmlPath, prefersBorder = false },
) {
  server.registerResource(
    name,
    uri,
    {
      title,
      description,
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder } },
    },
    async (resourceUri) => {
      const htmlPath = resolveHtmlPath();
      const html = await fs.readFile(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: resourceUri.href,
            mimeType: APP_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder } },
          },
        ],
      };
    },
  );
}

/**
 * Connect an MCP server and client via a linked `InMemoryTransport` pair for testing.
 * Callers pass `Client` and `InMemoryTransport` from their workspace SDK version.
 */
export async function connectInMemoryMcpPair({
  server,
  Client,
  InMemoryTransport,
  clientInfo = { name: 'test-client', version: '1.0.0' },
}) {
  const client = new Client(clientInfo);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
