#!/usr/bin/env node
/**
 * Smoke test: spawn the MCP server, send initialize + tools/list, verify response.
 * Does NOT hit the live Cryptair API. Run after `npm run build`.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, 'dist', 'index.js');

const proc = spawn('node', [serverPath], {
  stdio: ['pipe', 'pipe', 'inherit'],
});

let buffer = '';
const responses = [];
let resolveNext = null;

proc.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      responses.push(msg);
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r(msg);
      }
    } catch (e) {
      console.error('Could not parse MCP line:', line);
    }
  }
});

function send(msg) {
  proc.stdin.write(JSON.stringify(msg) + '\n');
}

function waitForResponse(id, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for response id=${id}`)), timeoutMs);
    const check = () => {
      const found = responses.find((r) => r.id === id);
      if (found) {
        clearTimeout(timer);
        return resolve(found);
      }
      resolveNext = () => {
        clearTimeout(timer);
        check();
      };
    };
    check();
  });
}

async function main() {
  // 1. initialize
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '0.0.1' },
    },
  });
  const initResp = await waitForResponse(1);
  if (initResp.error) throw new Error(`initialize error: ${JSON.stringify(initResp.error)}`);
  console.log('✓ initialize OK; server:', initResp.result?.serverInfo);

  // 2. notifications/initialized
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // 3. tools/list
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const listResp = await waitForResponse(2);
  if (listResp.error) throw new Error(`tools/list error: ${JSON.stringify(listResp.error)}`);

  const tools = listResp.result?.tools || [];
  const expectedTools = [
    'certify_document',
    'verify_document',
    'initiate_attestation',
    'submit_attestation',
    'check_attestation',
    'register_agent',
  ];
  const toolNames = tools.map((t) => t.name).sort();
  console.log('✓ tools/list returned:', toolNames);

  for (const expected of expectedTools) {
    if (!toolNames.includes(expected)) {
      throw new Error(`Missing expected tool: ${expected}`);
    }
  }

  // Check each tool has a description and inputSchema
  for (const tool of tools) {
    if (!tool.description) throw new Error(`Tool ${tool.name} missing description`);
    if (!tool.inputSchema) throw new Error(`Tool ${tool.name} missing inputSchema`);
  }
  console.log('✓ all tools have descriptions and input schemas');

  // 4. Verify register_agent rejects bad input (no email)
  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'register_agent',
      arguments: {}, // missing email — should fail
    },
  });
  const callResp = await waitForResponse(3);
  if (!callResp.error && !callResp.result?.isError) {
    throw new Error(`register_agent with no email should have failed, got: ${JSON.stringify(callResp)}`);
  }
  console.log('✓ register_agent properly rejects missing required args');

  console.log('\nAll smoke checks passed.');
  proc.kill();
  process.exit(0);
}

main().catch((err) => {
  console.error('Smoke test FAILED:', err.message);
  proc.kill();
  process.exit(1);
});
