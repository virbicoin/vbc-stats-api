'use strict';

// Runs the reporter (app.js) between a fake node and a fake stats server, the way it runs in
// production between Ovbc and vbc-stats: it reads the node over JSON-RPC (web3 0.15.3, block and
// pending filters) and logs in to the stats server's /api endpoint over Primus with the shared
// secret. Checks the login, then that the node's block and stats arrive, then that a new block
// on the node is sent on by the block filter.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { after, before, test } = require('node:test');
const Primus = require('primus');

const SECRET = 'test-secret';
const NAME = 'Test-Reporter01';
const ID = 'testReporter01'; // the id is the name in camelCase (lib/node.js)
const FIRST = 3486000;

// --- a node whose chain grows when the test says so ---------------------------------------------

let head = FIRST;
const hex = (n) => '0x' + n.toString(16);
const hash = (n) => '0x' + n.toString(16).padStart(64, '0');
const EMPTY_ROOT = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421';
const block = (n) => ({
  number: hex(n),
  hash: hash(n),
  parentHash: hash(n - 1),
  nonce: '0x0000000000000000',
  sha3Uncles: '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347',
  logsBloom: '0x' + '0'.repeat(512),
  transactionsRoot: EMPTY_ROOT,
  stateRoot: hash(n),
  receiptsRoot: EMPTY_ROOT,
  miner: '0x' + '0'.repeat(40),
  difficulty: '0x5c0000000',
  totalDifficulty: '0x' + (BigInt(n) * 0x5c0000000n).toString(16),
  extraData: '0x',
  size: '0x220',
  gasLimit: '0x7a1200',
  gasUsed: '0x0',
  timestamp: hex(1765000000 + (n - FIRST) * 13),
  transactions: [],
  uncles: [],
});

const filters = new Map();
let nextFilter = 1;
const answers = {
  web3_clientVersion: () => 'Ovbc/v3.3.12-stable/linux-x64/rustc1.75.0',
  net_version: () => '329',
  net_listening: () => true,
  net_peerCount: () => '0x12',
  eth_protocolVersion: () => '0x3f',
  eth_coinbase: () => '0x' + '0'.repeat(40),
  eth_blockNumber: () => hex(head),
  eth_gasPrice: () => '0x3b9aca00',
  eth_hashrate: () => '0x0',
  eth_mining: () => false,
  eth_syncing: () => false,
  eth_getBlockByNumber: ([n]) => block(n === 'latest' || n === 'pending' ? head : parseInt(n, 16)),
  eth_getBlockByHash: ([h]) => block(parseInt(h, 16)),
  eth_getBlockTransactionCountByNumber: () => '0x0',
  eth_getBlockTransactionCountByHash: () => '0x0',
  eth_newBlockFilter: () => {
    const id = hex(nextFilter++);
    filters.set(id, { blocks: true, seen: head });
    return id;
  },
  eth_newPendingTransactionFilter: () => {
    const id = hex(nextFilter++);
    filters.set(id, { blocks: false });
    return id;
  },
  eth_getFilterChanges: ([id]) => {
    const filter = filters.get(id);
    if (!filter) throw { code: -32000, message: 'filter not found' };
    const changes = [];
    while (filter.blocks && filter.seen < head) changes.push(hash(++filter.seen));
    return changes;
  },
  eth_uninstallFilter: ([id]) => filters.delete(id),
};

function answer(request) {
  const reply = { jsonrpc: '2.0', id: request.id };
  const method = answers[request.method];
  if (!method) {
    reply.error = { code: -32601, message: 'Method not found: ' + request.method };
    return reply;
  }
  try {
    reply.result = method(request.params || []);
  } catch (error) {
    reply.error = error;
  }
  return reply;
}

const node = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    let request;
    try {
      request = JSON.parse(body);
    } catch {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(request) ? request.map(answer) : answer(request)));
  });
});

// --- a stats server that records what the reporter sends -----------------------------------------

const stats = http.createServer();
const primus = new Primus(stats, { transformer: 'websockets', pathname: '/api' });
const received = []; // [event, payload] in order
let wake = () => {};
primus.on('connection', (spark) => {
  spark.on('data', (data) => {
    if (!data || !Array.isArray(data.emit)) return;
    const [event, payload] = data.emit;
    if (event === 'hello') {
      // vbc-stats checks the secret here and answers 'ready'
      spark.write({ emit: ['ready'] });
    }
    received.push([event, payload]);
    wake();
  });
});

/** Waits for a message the reporter sent, among all it has sent so far. */
async function sent(event, match = () => true, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = received.find(([e, payload]) => e === event && match(payload));
    if (found) return found[1];
    const left = deadline - Date.now();
    if (left <= 0) assert.fail(`no '${event}' message in time; received: ${received.map(([e]) => e)}\n${output}`);
    await new Promise((resolve) => {
      wake = resolve;
      setTimeout(resolve, Math.min(left, 500));
    });
  }
}

// --- the reporter -------------------------------------------------------------------------------

let reporter;
let output = '';

before(async () => {
  node.listen(0, '127.0.0.1');
  stats.listen(0, '127.0.0.1');
  await Promise.all([once(node, 'listening'), once(stats, 'listening')]);
  reporter = spawn(process.execPath, [path.join(__dirname, '..', 'app.js')], {
    env: {
      ...process.env,
      RPC_HOST: '127.0.0.1',
      RPC_PORT: String(node.address().port),
      WS_SERVER: `ws://127.0.0.1:${stats.address().port}`,
      WS_SECRET: SECRET,
      INSTANCE_NAME: NAME,
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  reporter.stdout.on('data', (chunk) => (output += chunk));
  reporter.stderr.on('data', (chunk) => (output += chunk));
});

after(async () => {
  if (reporter && reporter.exitCode === null) {
    reporter.kill('SIGKILL');
    await once(reporter, 'exit');
  }
  primus.destroy({ close: false });
  stats.close();
  node.close();
});

test('the reporter logs in with its name and the shared secret', async () => {
  const hello = await sent('hello');
  assert.equal(hello.id, ID);
  assert.equal(hello.info.name, NAME);
  assert.equal(hello.secret, SECRET);
  assert.equal(hello.info.node, 'Ovbc/v3.3.12-stable/linux-x64/rustc1.75.0');
  assert.equal(hello.info.net, '329');
});

test("after the login it sends the node's latest block and its stats", async () => {
  const latest = await sent('block', (p) => p.block && p.block.number === FIRST);
  assert.equal(latest.id, ID);
  assert.equal(latest.block.hash, hash(FIRST));
  const reported = await sent('stats', (p) => p.stats && p.stats.peers === 18);
  assert.equal(reported.stats.active, true);
  // web3 0.15 gives the gas price as a decimal string; vbc-stats reads it with parseInt
  assert.equal(reported.stats.gasPrice, '1000000000');
});

test('a new block on the node is sent on through the block filter', async () => {
  head = FIRST + 1;
  const update = await sent('block', (p) => p.block && p.block.number === FIRST + 1);
  assert.equal(update.block.parentHash, hash(FIRST));
});
