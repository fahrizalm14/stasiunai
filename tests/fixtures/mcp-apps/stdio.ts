// stdio entry of the test server; also bundled into the test .mcpb package.
import { createInterface } from 'node:readline';
import { createTestServer } from './core.js';

const server = createTestServer();
console.error('Server uji siap'); // Diagnostics belong on stderr.
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  void server.handle(JSON.parse(line)).then(reply => { if (reply) process.stdout.write(JSON.stringify(reply) + '\n'); });
}).on('close', () => process.exit(0));
