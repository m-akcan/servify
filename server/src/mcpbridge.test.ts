/**
 * `servify mcp` (the stdio → HTTP bridge) must exit when its client goes away, even while a request to /mcp is
 * still open (issue #8: over SSH every closed session left an orphaned bridge behind).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/servify.mjs', import.meta.url));

test('the MCP bridge exits when stdin closes, even with a request to /mcp still open', async () => {
  let seen = 0;
  // Answers nothing: the bridge's POST stays open and keeps its event loop busy, as a live /mcp stream would.
  const server = createServer(() => void seen++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const child = spawn(process.execPath, [bin, 'mcp'], {
    env: { ...process.env, SERVIFY_URL: `http://127.0.0.1:${port}`, SERVIFY_TOKEN: 'svf_test' },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n');
    for (let i = 0; i < 100 && !seen; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(seen, 'the bridge reached the server');
    const exited = once(child, 'exit');
    child.stdin.end();
    const result = await Promise.race([exited.then(() => 'exited'), new Promise((r) => setTimeout(() => r('still running'), 4000))]);
    assert.equal(result, 'exited');
  } finally {
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
});
