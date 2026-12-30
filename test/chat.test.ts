import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startServer } from './helpers.ts';

const lobby = { roomId: 'lobby' };

test('people in a room see each other’s messages and the history', async (t) => {
  const server = await startServer(t);
  const ann = await server.join('Ann');
  await ann.ask('joinRoom', lobby);
  assert.deepEqual(await ann.ask('send', { ...lobby, text: ' hello ' }), { ok: true });

  const bob = await server.join('Bob');
  const { messages } = await bob.ask('joinRoom', lobby);
  assert.deepEqual(messages.map((m: any) => [m.author, m.text]), [['Ann', 'hello']]);

  await bob.ask('send', { ...lobby, text: 'hi Ann' });
  assert.equal((await ann.see('message', (m) => m.text === 'hi Ann')).author, 'Bob');
});

test('a taken name is refused with a free suggestion, ignoring case', async (t) => {
  const server = await startServer(t);
  await server.join('Ann');
  await server.join('Ann 2');
  const other = server.connect();
  const refused = await other.ask('join', { name: 'ANN' });
  assert.equal(refused.ok, false);
  assert.equal(refused.suggestion, 'ANN 3');
  assert.equal((await other.ask('join', { name: refused.suggestion })).ok, true);
});

test('names with colons, invisible characters or the wrong length are refused', async (t) => {
  const server = await startServer(t);
  const client = server.connect();
  for (const name of ['a', 'x'.repeat(25), 'w:Ann', 'An\u200bn', '', null, 7]) {
    assert.equal((await client.ask('join', { name })).ok, false, String(name));
  }
});

test('a whisper reaches its two people and nobody else, and is not stored', async (t) => {
  const server = await startServer(t);
  const [ann, bob, eve] = [await server.join('Ann'), await server.join('Some Bro'), await server.join('Eve')];
  for (const client of [ann, bob, eve]) await client.ask('joinRoom', lobby);

  await ann.ask('whisper', { to: bob.id, text: 'psst: a:b' });
  for (const client of [ann, bob]) {
    const whisper = await client.see('whisper');
    assert.equal(whisper.text, 'psst: a:b');
    assert.equal(whisper.from.name, 'Ann');
    assert.equal(whisper.to.name, 'Some Bro');
  }
  await eve.ask('typing', { ...lobby, typing: false });
  assert.equal(eve.all('whisper').length, 0);
  assert.equal(server.store.messages('lobby', 10).length, 0);
  assert.equal((await ann.ask('whisper', { to: ann.id, text: 'me' })).ok, false);
});

test('you can be in several rooms, and only hear the rooms you are in', async (t) => {
  const server = await startServer(t);
  const [ann, bob] = [await server.join('Ann'), await server.join('Bob')];
  const { roomId } = await ann.ask('createRoom', { name: 'Garden' });
  await ann.ask('joinRoom', { roomId });
  await ann.ask('joinRoom', lobby);
  await bob.ask('joinRoom', lobby);

  assert.equal((await bob.ask('send', { roomId, text: 'let me in' })).error, 'Join Garden first.');
  await ann.ask('send', { roomId, text: 'secret' });
  await ann.ask('send', { ...lobby, text: 'public' });
  await bob.see('message', (m) => m.text === 'public');
  assert.deepEqual(bob.all('message').map((m) => m.text), ['public']);
  assert.equal((await bob.ask('createRoom', { name: 'garden' })).ok, false);
});

test('only the creator can remove a room, and removing it deletes the messages', async (t) => {
  const server = await startServer(t);
  const [ann, bob] = [await server.join('Ann'), await server.join('Bob')];
  const { roomId } = await ann.ask('createRoom', { name: 'Garden' });
  for (const client of [ann, bob]) await client.ask('joinRoom', { roomId });
  await bob.ask('send', { roomId, text: 'hi' });

  assert.equal((await bob.ask('removeRoom', { roomId })).ok, false);
  assert.equal((await ann.ask('removeRoom', lobby)).ok, false);
  assert.equal((await ann.ask('removeRoom', { roomId })).ok, true);
  assert.equal((await bob.see('roomRemoved')).name, 'Garden');
  assert.equal((await bob.ask('send', { roomId, text: 'still here?' })).ok, false);
  assert.equal(server.store.messages(roomId, 10).length, 0);
});

test('rooms, messages and room ownership survive a restart', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'advanced-chat-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const databasePath = join(folder, 'chat.db');

  const first = await startServer(t, { databasePath });
  const ann = await first.join('Ann');
  const { roomId } = await ann.ask('createRoom', { name: 'Garden' });
  await ann.ask('joinRoom', { roomId });
  await ann.ask('send', { roomId, text: 'remember me' });
  await first.close();

  const second = await startServer(t, { databasePath });
  const back = await second.join('Ann', { token: ann.token });
  assert.equal(back.id, ann.id);
  const { messages } = await back.ask('joinRoom', { roomId });
  assert.equal(messages[0].text, 'remember me');
  assert.equal((await back.ask('removeRoom', { roomId })).ok, true);
});

test('two tabs with one token are one person until both close', async (t) => {
  const server = await startServer(t);
  const bob = await server.join('Bob');
  await bob.ask('joinRoom', lobby);
  const tab1 = await server.join('Ann');
  const tab2 = await server.join('Ann', { token: tab1.token });
  await tab1.ask('joinRoom', lobby);
  await tab2.ask('joinRoom', lobby);

  tab1.socket.disconnect();
  await bob.ask('send', { ...lobby, text: 'ping' });
  await tab2.see('message', (m) => m.text === 'ping');
  assert.equal(bob.all('notice').filter((n) => n.text === 'Ann left.').length, 0);
  tab2.socket.disconnect();
  await bob.see('notice', (n) => n.text === 'Ann left.');
});

test('typing works for names with spaces and clears when the message is sent', async (t) => {
  const server = await startServer(t);
  const [ann, bob] = [await server.join('Ann'), await server.join('Some Bro')];
  for (const client of [ann, bob]) await client.ask('joinRoom', lobby);
  await bob.ask('typing', { ...lobby, typing: true });
  assert.equal((await ann.see('typing', (e) => e.typing)).name, 'Some Bro');
  await bob.ask('send', { ...lobby, text: 'done' });
  await ann.see('typing', (e) => !e.typing);
});

test('bad payloads get an error and the server keeps going', async (t) => {
  t.mock.method(console, 'error', () => {});
  const server = await startServer(t);
  const stranger = server.connect();
  assert.equal((await stranger.ask('send', { ...lobby, text: 'hi' })).error, 'Join the chat first.');

  const ann = await server.join('Ann');
  await ann.ask('joinRoom', lobby);
  for (const input of [null, 'x', {}, { roomId: {}, text: 'x' }, { ...lobby, text: { a: 1 } }, { ...lobby, text: 'x'.repeat(2001) }]) {
    assert.equal((await ann.ask('send', input)).ok, false);
  }
  (ann.socket as any).emit('send');
  (ann.socket as any).emit('send', { ...lobby, text: 'no ack' }, 'not a function');
  await ann.see('message', (m) => m.text === 'no ack');
});

test('flooding is refused after 10 messages', async (t) => {
  const server = await startServer(t);
  const ann = await server.join('Ann');
  await ann.ask('joinRoom', lobby);
  const results = [];
  for (let i = 0; i < 11; i++) results.push((await ann.ask('send', { ...lobby, text: `${i}` })).ok);
  assert.deepEqual(results, [...Array(10).fill(true), false]);
});

test('the page, its scripts and its font are served', async (t) => {
  const server = await startServer(t);
  for (const path of ['/', '/js/client.js', '/css/app.css', '/font/wght.css', '/socket.io/socket.io.esm.min.js']) {
    assert.equal((await fetch(server.url + path)).status, 200, path);
  }
  assert.match((await fetch(server.url)).headers.get('content-security-policy') ?? '', /default-src 'self'/);
});
