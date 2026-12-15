import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';

// A multi-process scenario may allocate several origins before starting them.
const allocated = new Set();

// Windows can allocate ports such as 6666 that both fetch and Chromium block.
// Bind in the dynamic range and retry only when a candidate is unavailable.
export async function listenForTest(server) {
  for (let attempt = 1; ; attempt++) {
    if (allocated.size >= 16384) throw new Error('Test port range exhausted');
    let port;
    do { port = randomInt(49152, 65536); } while (allocated.has(port));
    allocated.add(port);
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return port;
    } catch (error) {
      if (attempt >= 32 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
}

export async function freePort() {
  const probe = createServer();
  const port = await listenForTest(probe);
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}
