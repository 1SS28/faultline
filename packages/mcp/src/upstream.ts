import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const VERSION = '0.1.0';

/** The environment a server is started with: this process's, minus the names in `without`. */
export function serverEnv(base: Record<string, string | undefined>, options: { without?: string[] } = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !options.without?.includes(entry[0])));
}

/**
 * Starts an MCP server as a child process and connects to it. The child gets this process's environment,
 * which is usually where its own credentials are. Name in `without` anything it has no business seeing.
 */
export async function connectUpstream(command: string, args: string[], options: { without?: string[]; cwd?: string } = {}): Promise<Client> {
  const env = serverEnv(process.env, options);
  const client = new Client({ name: 'faultline-mcp-proxy', version: VERSION });
  await client.connect(new StdioClientTransport({ command, args, env, cwd: options.cwd }));
  return client;
}

/** Connects to a server that is reached over HTTP. `bearer` is sent as its Authorization header and never leaves that server's origin. */
export async function connectRemote(url: string, options: { bearer?: string } = {}): Promise<Client> {
  const target = new URL(url);
  // the address isn't repeated in these: it is where a secret would be
  if (target.username || target.password) throw new Error('The address has a user name or password in it. Leave them out and give the token by itself');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && local)) throw new Error(`${target.protocol}//${target.host} is not an https address. Plain http is only for a server on this machine`);
  const client = new Client({ name: 'faultline-mcp-proxy', version: VERSION });
  await client.connect(new StreamableHTTPClientTransport(target, { requestInit: options.bearer ? { headers: { Authorization: `Bearer ${options.bearer}` } } : undefined }));
  return client;
}
