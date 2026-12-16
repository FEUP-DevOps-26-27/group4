// Tests for src/index.js, which docker compose also runs by hand to grant roles (see the README).
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

test('loading it opens no broker connection, so a one-off command ends by itself', async () => {
  let connections = 0;
  const sockets = [];
  const broker = net.createServer((s) => { connections += 1; sockets.push(s); s.on('error', () => {}); });
  await new Promise((resolve) => { broker.listen(0, '127.0.0.1', resolve); });
  // The variables of the users container, with a broker that accepts the connection and keeps it open.
  const child = spawn(process.execPath, ['-e', "require('./src/index.js')"], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, AMQP_HOST: '127.0.0.1', AMQP_PORT: String(broker.address().port), AMQP_USER: 'u', AMQP_PASSWORD: 'p' },
    stdio: 'ignore',
  });
  const ended = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 8000);
    child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
  sockets.forEach((s) => s.destroy());
  await new Promise((resolve) => { broker.close(resolve); });
  expect({ ended, connections }).toEqual({ ended: true, connections: 0 });
}, 15000);
