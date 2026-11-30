import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const packageName = '@xzxzzx/bilibili-mcp';
const packageVersion = '1.14.6';
const requestTimeout = 30_000;

async function installedPackage() {
  const local = fileURLToPath(new URL('../node_modules/@xzxzzx/bilibili-mcp/', import.meta.url));
  try {
    const pkg = JSON.parse(await readFile(join(local,'package.json'),'utf8'));
    if (pkg.name === packageName && pkg.version === packageVersion) return local;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('MCP_RUNTIME_INVALID_RETRY_SETUP');
  }
  const cache = process.env.npm_config_cache ||
    join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'npm-cache');
  const base = join(cache, '_npx');
  for (const dir of (await readdir(base).catch(() => [])).sort()) {
    const candidate = join(base, dir, 'node_modules', packageName);
    try {
      const pkg = JSON.parse(await readFile(join(candidate, 'package.json'), 'utf8'));
      if (pkg.name === packageName && pkg.version === packageVersion) return candidate;
    } catch {
      // Ignore missing packages and incomplete cache entries.
    }
  }
  throw new Error('SUPPORTED_MCP_PACKAGE_NOT_FOUND');
}

export async function withBilibiliMcp(run) {
  // Resolve the pinned, already-installed package. Launch its declared binary.
  const root = resolve(await installedPackage());
  const manifestPath = join(root, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.name !== packageName || manifest.version !== packageVersion ||
      typeof manifest.bin?.['bilibili-mcp'] !== 'string') {
    throw new Error('MCP_STDIO_PACKAGE_MISMATCH');
  }
  const entry = resolve(root, manifest.bin['bilibili-mcp']);
  if (!entry.startsWith(root + sep)) throw new Error('MCP_STDIO_INVALID_ENTRY');
  const require = createRequire(manifestPath);
  const [
    { Client },
    { StdioClientTransport, getDefaultEnvironment },
  ] = await Promise.all([
    import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')).href),
    import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href),
  ]);
  const client = new Client({ name: 'video-scout', version: '0.4.0' });
  const env = getDefaultEnvironment();
  if (process.platform === 'win32') {
    for (const key of ['LOCALAPPDATA', 'SystemDrive', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  for (const key of ['BILIBILI_SESSDATA','BILIBILI_BILI_JCT','BILIBILI_DEDEUSERID']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env,
    stderr: 'ignore',
  });
  try {
    await client.connect(transport, { timeout: requestTimeout });
    const tools = new Map();
    let cursor;
    do {
      const result = await client.listTools({ cursor }, { timeout: requestTimeout });
      for (const tool of result.tools) tools.set(tool.name, tool);
      cursor = result.nextCursor;
    } while (cursor);
    return await run({
      version: client.getServerVersion(),
      tools,
      async call(name, args) {
        if (!tools.has(name)) throw new Error('MCP_TOOL_UNAVAILABLE');
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: requestTimeout });
        if (result.isError) {
          const messages = result.content?.filter(item => item.type === 'text').map(item => item.text).join(' ') ?? '';
          const code = /\b(?:SUBTITLE_UNAVAILABLE|SUBTITLE_TOO_LARGE|BILIBILI_API_ERROR|COOKIE_EXPIRED|ACCESS_DENIED|RESOURCE_LIMIT)\b/.exec(messages)?.[0];
          return { ok: false, code: code ?? 'MCP_TOOL_ERROR' };
        }
        if (result.structuredContent !== undefined) return { ok: true, value: result.structuredContent };
        const content = result.content?.filter(item => item.type === 'text') ?? [];
        if (content.length !== 1) throw new Error('MCP_UNSUPPORTED_RESULT');
        try {
          return { ok: true, value: JSON.parse(content[0].text) };
        } catch {
          return { ok: true, value: content[0].text };
        }
      },
    });
  } finally {
    await client.close();
  }
}
