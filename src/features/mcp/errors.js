export class McpError extends Error {
  constructor(code, message) { super(message); this.name = 'McpError'; this.code = code; }
}
export const fail = (code, message) => new McpError(code, message);
