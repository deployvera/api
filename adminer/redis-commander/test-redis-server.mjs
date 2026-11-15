// Yalnız testler için: Docker olmadan çalışabilen, RESP2 konuşan küçük bir
// Redis taklidi. Bağlantıları, AUTH/SELECT çağrılarını kaydeder; gateway'in
// bilet deposu ve Redis Commander worker'ının hedefi olarak kullanılır.
import net from 'node:net';

const encode = (value) => {
  if (value === null || value === undefined) return '$-1\r\n';
  if (Array.isArray(value)) return `*${value.length}\r\n${value.map(encode).join('')}`;
  if (typeof value === 'number') return `:${value}\r\n`;
  if (value instanceof Error) return `-${value.message}\r\n`;
  if (typeof value === 'object' && value.status) return `+${value.status}\r\n`;
  const text = String(value);
  return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
};
const OK = { status: 'OK' };
const glob = (pattern) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

function parse(buffer) {
  const commands = [];
  let offset = 0;
  for (;;) {
    if (buffer[offset] !== 0x2a) break;
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const count = Number(buffer.subarray(offset + 1, lineEnd));
    let cursor = lineEnd + 2;
    const args = [];
    for (let i = 0; i < count; i++) {
      const sizeEnd = buffer.indexOf('\r\n', cursor);
      if (sizeEnd < 0) return { commands, rest: buffer.subarray(offset) };
      const size = Number(buffer.subarray(cursor + 1, sizeEnd));
      if (buffer.length < sizeEnd + 2 + size + 2) return { commands, rest: buffer.subarray(offset) };
      args.push(buffer.subarray(sizeEnd + 2, sizeEnd + 2 + size).toString());
      cursor = sizeEnd + 2 + size + 2;
    }
    commands.push(args);
    offset = cursor;
  }
  return { commands, rest: buffer.subarray(offset) };
}

export async function startTestRedis({ username = null, password = null } = {}) {
  const data = new Map();
  const state = { data, auths: [], selects: [], connections: 0, active: 0 };
  const run = (session, [name = '', ...args]) => {
    const command = name.toUpperCase();
    if (command === 'AUTH') {
      const [user, pass] = args.length === 2 ? args : ['default', args[0]];
      state.auths.push([user, pass]);
      if (password && pass === password && (!username || user === username)) { session.authed = true; return OK; }
      return new Error('WRONGPASS invalid username-password pair or user is disabled.');
    }
    if (password && !session.authed && command !== 'QUIT') return new Error('NOAUTH Authentication required.');
    switch (command) {
      case 'PING': return { status: 'PONG' };
      case 'CLIENT': return OK;
      case 'SELECT': state.selects.push(Number(args[0])); return OK;
      case 'INFO': return '# Server\r\nredis_version:7.2.4\r\nredis_mode:standalone\r\nloading:0\r\n# Cluster\r\ncluster_enabled:0\r\n# Keyspace\r\n'
        + (data.size ? `db0:keys=${data.size},expires=0,avg_ttl=0\r\n` : '');
      case 'COMMAND': return [];
      case 'CONFIG': return ['databases', '16'];
      case 'DBSIZE': return data.size;
      case 'SET': data.set(args[0], args[1]); return OK;
      case 'GET': return data.get(args[0]) ?? null;
      case 'GETDEL': { const value = data.get(args[0]) ?? null; data.delete(args[0]); return value; }
      case 'DEL': return args.filter((key) => data.delete(key)).length;
      case 'EXISTS': return args.filter((key) => data.has(key)).length;
      case 'TYPE': return { status: data.has(args[0]) ? 'string' : 'none' };
      case 'TTL': case 'PTTL': return data.has(args[0]) ? -1 : -2;
      case 'STRLEN': return String(data.get(args[0]) ?? '').length;
      case 'SCAN': {
        const at = args.findIndex((value) => value.toUpperCase() === 'MATCH');
        const matcher = glob(at >= 0 ? args[at + 1] : '*');
        return ['0', [...data.keys()].filter((key) => matcher.test(key))];
      }
      case 'QUIT': session.quit = true; return OK;
      default: return new Error(`ERR unknown command '${name}'`);
    }
  };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    state.connections += 1;
    state.active += 1;
    const session = { authed: false, quit: false };
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      const { commands, rest } = parse(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const command of commands) socket.write(encode(run(session, command)));
      if (session.quit) socket.end();
    });
    socket.on('error', () => {});
    socket.on('close', () => { state.active -= 1; sockets.delete(socket); });
  });
  await new Promise((resolve) => server.listen(0, resolve));
  return { port: server.address().port, state, close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }) };
}
