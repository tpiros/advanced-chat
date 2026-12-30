import { io } from '/socket.io/socket.io.esm.min.js';
import { createDictation } from './speech.js';

const $ = (id) => document.getElementById(id);
const socket = io();

/** Text always goes in through textContent or append, so a message can never become HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child !== null));
  return node;
}

const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const clock = (ms, zone) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: zone });

/* State */
let me = null;
let agentName = null;
let lobbyId = null;
let people = [];
let rooms = [];
let currentId = null;
let whisperTo = null;
/** Room id to { lines, unread, typing }. Only rooms we have joined are in here. */
const joined = new Map();
/** Agent replies still being written, by reply id. */
const replies = new Map();

const request = (event, input = {}) =>
  new Promise((resolve) => {
    socket.timeout(10_000).emit(event, input, (error, result) => {
      resolve(error ? { ok: false, error: 'The server did not answer. Try again.' } : result);
    });
  });

const currentRoom = () => rooms.find((room) => room.id === currentId);
const showError = (text = '') => ($('send-error').textContent = text);

/* Joining */
const saved = {
  get: (key) => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key, value) => { try { localStorage.setItem(key, value); } catch { /* Private mode. We just forget them. */ } },
};
$('name').value = saved.get('name') ?? '';
$('name').focus();

async function join(name) {
  const mobile = navigator.userAgentData?.mobile ?? /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  const result = await request('join', { name, token: saved.get('token') ?? undefined, mobile, timeZone });
  if (!result.ok) return result;
  ({ me, agentName, lobbyId } = result);
  saved.set('token', result.token);
  saved.set('name', me.name);
  return result;
}

$('join-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('join-error').textContent = '';
  $('use-suggestion').hidden = true;
  const result = await join($('name').value);
  if (!result.ok) {
    $('join-error').textContent = result.error;
    if (result.suggestion) {
      $('use-suggestion').hidden = false;
      $('use-suggestion').textContent = `Join as ${result.suggestion}`;
      $('use-suggestion').onclick = () => {
        $('name').value = result.suggestion;
        $('join-form').requestSubmit();
      };
    }
    return;
  }
  $('join-screen').hidden = true;
  $('chat-screen').hidden = false;
  await openRoom(lobbyId);
  $('text').focus();
});

socket.on('disconnect', () => {
  if (me) showError('Lost the connection. Reconnecting…');
});

/** The server forgets which rooms a dropped connection was in, so ask for them again. */
socket.on('connect', async () => {
  if (!me) return;
  const wanted = [...joined.keys()];
  const result = await join(me.name);
  if (!result.ok) return showError(`${result.error} Reload the page to pick another name.`);
  replies.clear();
  joined.clear();
  for (const id of wanted) await loadRoom(id);
  if (!joined.has(currentId)) await openRoom(lobbyId);
  render();
  showError();
});

/* Rooms */
async function loadRoom(id) {
  const result = await request('joinRoom', { roomId: id });
  if (result.ok) joined.set(id, { lines: result.messages.map((message) => ({ type: 'message', message })), unread: 0, typing: new Map() });
  return result;
}

async function openRoom(id) {
  if (!joined.has(id)) {
    const result = await loadRoom(id);
    if (!result.ok) return showError(result.error);
  }
  currentId = id;
  joined.get(id).unread = 0;
  setWhisper(null);
  toggleSide(false);
  showError();
  render();
  scrollToEnd();
}

async function leave(id) {
  const result = await request('leaveRoom', { roomId: id });
  if (!result.ok) return showError(result.error);
  joined.delete(id);
  await openRoom([...joined.keys()].at(-1) ?? lobbyId);
}

socket.on('rooms', (list) => {
  rooms = list;
  renderSide();
  renderHeader();
});

socket.on('people', (list) => {
  people = list;
  renderSide();
});

socket.on('roomRemoved', async ({ roomId, name }) => {
  const wasMine = rooms.some((room) => room.id === roomId && room.ownerId === me.id);
  joined.delete(roomId);
  if (currentId !== roomId) return renderSide();
  await openRoom(lobbyId);
  if (!wasMine) showError(`${name} was removed by the person who created it.`);
});

/* Messages */
/** The transcript is redrawn often, so screen readers listen to this short list of new lines instead. */
function announce(text) {
  $('announcer').append(el('p', {}, text));
  while ($('announcer').childElementCount > 20) $('announcer').firstChild.remove();
}

function addLine(roomId, line, { unread = false } = {}) {
  const room = joined.get(roomId);
  if (!room) return;
  const atEnd = isAtEnd();
  room.lines.push(line);
  if (roomId === currentId) {
    if (line.type === 'message') announce(`${line.message.author}: ${line.message.text}`);
    if (line.type === 'whisper') announce(`${line.whisper.from.name} whispers: ${line.whisper.text}`);
    if (line.type === 'notice') announce(line.text);
    renderTranscript();
    if (atEnd || line.message?.authorId === me.id) scrollToEnd();
  } else if (unread) {
    room.unread++;
    renderSide();
  }
}

socket.on('message', (message) => {
  // The finished reply takes the place of the draft we were showing.
  if (message.kind === 'agent') dropDraft((reply) => reply.roomId === message.roomId);
  addLine(message.roomId, { type: 'message', message }, { unread: true });
});

socket.on('notice', ({ roomId, text }) => addLine(roomId, { type: 'notice', text }));

/** Whispers belong to no room, so they show up in whichever one you are looking at. */
socket.on('whisper', (whisper) => {
  if (whisper.from.id === 'agent') dropDraft((reply) => reply.whisper);
  addLine(currentId, { type: 'whisper', whisper });
});

/* The agent */
function dropDraft(matches) {
  for (const reply of replies.values()) {
    if (!matches(reply)) continue;
    const lines = joined.get(reply.shownIn)?.lines;
    const index = lines?.findIndex((line) => line.reply === reply) ?? -1;
    if (index >= 0) lines.splice(index, 1);
  }
}

socket.on('agentStart', ({ replyId, roomId, whisper }) => {
  const reply = { id: replyId, roomId, whisper: Boolean(whisper), shownIn: roomId ?? currentId, text: '', lookups: [], startedAt: Date.now() };
  replies.set(replyId, reply);
  addLine(reply.shownIn, { type: 'draft', reply });
});

function updateReply(replyId, change) {
  const reply = replies.get(replyId);
  if (!reply) return;
  change(reply);
  if (reply.shownIn !== currentId) return;
  const atEnd = isAtEnd();
  reply.node?.isConnected ? fillDraft(reply) : renderTranscript();
  if (atEnd) scrollToEnd();
}
socket.on('agentLookup', ({ replyId, text }) => updateReply(replyId, (reply) => reply.lookups.push(text)));
socket.on('agentText', ({ replyId, text }) => updateReply(replyId, (reply) => (reply.text += text)));

socket.on('agentEnd', ({ replyId, error }) => {
  const reply = replies.get(replyId);
  if (!reply) return;
  dropDraft((other) => other === reply);
  replies.delete(replyId);
  if (error) addLine(reply.shownIn, { type: 'notice', text: error });
  else if (reply.shownIn === currentId) renderTranscript();
});

/* Typing */
let typingSent = false;
let typingTimer;
function setTyping(typing) {
  clearTimeout(typingTimer);
  if (typing) typingTimer = setTimeout(() => setTyping(false), 4000);
  if (typing === typingSent) return;
  typingSent = typing;
  if (joined.has(currentId)) void request('typing', { roomId: currentId, typing });
}

socket.on('typing', ({ roomId, personId, name, typing }) => {
  const room = joined.get(roomId);
  if (!room) return;
  if (typing) room.typing.set(personId, name);
  else room.typing.delete(personId);
  renderTyping();
});

/* Writing */
function setWhisper(person) {
  whisperTo = person;
  $('whisper-bar').hidden = !person;
  $('whisper-label').textContent = person ? `Whispering to ${person.name}. Only they will see it.` : '';
  $('text').placeholder = person ? `Whisper to ${person.name}` : `Message ${currentRoom()?.name ?? 'the room'}`;
  document.querySelector('.composer').classList.toggle('whispering', Boolean(person));
}
$('cancel-whisper').addEventListener('click', () => { setWhisper(null); $('text').focus(); });

$('send-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  dictation?.stop();
  const text = $('text').value;
  if (!text.trim()) return;
  setTyping(false);
  showError();

  // The original w:NAME:MESSAGE shortcut still works.
  const shortcut = text.match(/^w:([^:]+):([^]+)$/);
  let result;
  if (shortcut) {
    const person = people.find(({ name }) => name.toLowerCase() === shortcut[1].trim().toLowerCase());
    result = person
      ? await request('whisper', { to: person.id, text: shortcut[2] })
      : { ok: false, error: `Nobody called ${shortcut[1].trim()} is online.` };
  } else if (whisperTo) result = await request('whisper', { to: whisperTo.id, text });
  else result = await request('send', { roomId: currentId, text });

  if (!result.ok) return showError(result.error);
  if ($('text').value === text) $('text').value = '';
});

$('text').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('send-form').requestSubmit();
  }
});
$('text').addEventListener('input', () => {
  // Whispers are private, and so is the fact that you are writing one.
  const isPublic = !whisperTo && !/^w:/.test($('text').value);
  setTyping(isPublic && $('text').value !== '');
});

const dictation = createDictation({
  onText: (text) => ($('text').value = text),
  onError: showError,
  onStateChange: (listening) => {
    $('dictate').textContent = listening ? 'Stop dictating' : 'Dictate';
    $('dictate').setAttribute('aria-pressed', String(listening));
  },
});
$('dictate').hidden = !dictation;
$('dictate').addEventListener('click', () => dictation.toggle($('text').value));

/* Dialogs and the side panel */
$('new-room').addEventListener('click', () => {
  $('room-error').textContent = '';
  $('room-form').reset();
  $('room-dialog').showModal();
});
$('cancel-room').addEventListener('click', () => $('room-dialog').close());
$('room-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const result = await request('createRoom', { name: $('new-room-name').value });
  if (!result.ok) return ($('room-error').textContent = result.error);
  $('room-dialog').close();
  await openRoom(result.roomId);
  $('text').focus();
});

$('leave-room').addEventListener('click', () => leave(currentId));
$('remove-room').addEventListener('click', () => {
  $('remove-title').textContent = `Remove ${currentRoom().name}?`;
  $('remove-dialog').showModal();
});
$('cancel-remove').addEventListener('click', () => $('remove-dialog').close());
$('remove-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('remove-dialog').close();
  const result = await request('removeRoom', { roomId: currentId });
  if (!result.ok) showError(result.error);
});

function toggleSide(open) {
  $('chat-screen').classList.toggle('side-open', open);
  $('show-side').setAttribute('aria-expanded', String(open));
  $('show-side').textContent = open ? 'Back to messages' : 'Rooms and people';
}
$('show-side').addEventListener('click', () => toggleSide(!$('chat-screen').classList.contains('side-open')));

/* Rendering */
function render() {
  renderSide();
  renderHeader();
  renderTranscript();
  renderTyping();
}

function renderHeader() {
  const room = currentRoom();
  if (!room || !me) return;
  $('room-name').textContent = room.name;
  document.title = `${room.name} | Advanced chat`;
  $('leave-room').hidden = room.id === lobbyId;
  $('remove-room').hidden = room.ownerId !== me.id;
  if (!whisperTo) $('text').placeholder = `Message ${room.name}`;
}

function renderSide() {
  if (!me) return;
  $('rooms').replaceChildren(
    ...rooms.map((room) => {
      const unread = joined.get(room.id)?.unread ?? 0;
      const count = unread
        ? el('span', { className: 'count unread' }, `${unread} new`)
        : el('span', { className: 'count' }, room.people.length ? `${room.people.length} here` : 'empty');
      const button = el('button', { className: 'room-link', onclick: () => openRoom(room.id) }, el('span', {}, room.name), count);
      if (room.id === currentId) button.setAttribute('aria-current', 'true');
      return el('li', {}, button);
    }),
  );
  $('people').replaceChildren(
    ...people.map((person) => {
      const details = [];
      if (person.kind === 'agent') details.push('AI agent');
      else if (person.id === me.id) details.push('you');
      if (person.timeZone && person.timeZone !== timeZone) details.push(`${clock(Date.now(), person.timeZone)} there`);
      if (person.mobile) details.push('on a phone');
      const info = el('div', {}, el('b', {}, person.name), details.length ? el('small', {}, details.join(', ')) : null);
      const whisper = el('button', { className: 'quiet', onclick: () => { setWhisper(person); toggleSide(false); $('text').focus(); } }, 'Whisper');
      whisper.setAttribute('aria-label', `Whisper to ${person.name}`);
      return el('li', { className: `person ${person.kind}` }, info, person.id === me.id ? null : whisper);
    }),
  );
}

/** Marks @Pip in a message without ever building HTML from it. */
function withMentions(text) {
  if (!agentName) return [text];
  const escaped = agentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .split(new RegExp(`((?<![\\p{L}\\p{N}_])@${escaped}(?![\\p{L}\\p{N}_]))`, 'iu'))
    .map((part, index) => (index % 2 ? el('span', { className: 'mention' }, part) : part));
}

const sentence = (parts) => {
  const text = new Intl.ListFormat('en-GB', { type: 'conjunction' }).format(parts);
  return `${text[0].toUpperCase()}${text.slice(1)}.`;
};

function lineNode(kind, who, sentAt, isNew, ...body) {
  const time = el('time', { dateTime: new Date(sentAt).toISOString() }, clock(sentAt));
  return el('div', { className: `line ${kind}${isNew ? ' new-speaker' : ''}` }, el('div', { className: 'who' }, isNew ? who : ''), ...body, time);
}

function fillDraft(reply) {
  const status = reply.lookups.length ? sentence(reply.lookups) : reply.text ? '' : 'Reading the conversation…';
  reply.node.replaceChildren(
    el('div', { className: 'who' }, agentName),
    el('div', {}, reply.text ? el('div', { className: 'said' }, reply.text) : null, status ? el('div', { className: 'direction' }, status) : null),
    el('time', {}, clock(reply.startedAt)),
    el('button', { className: 'quiet stop', onclick: () => request('stopAgent', { replyId: reply.id }) }, `Stop ${agentName}`),
  );
}

function renderTranscript() {
  const lines = joined.get(currentId)?.lines ?? [];
  const nodes = [];
  if (!lines.some((line) => line.type !== 'notice')) {
    nodes.push(el('p', { className: 'empty' }, agentName ? `No messages yet. Say hello, or write @${agentName} and a question to bring the agent in.` : 'No messages yet. Say hello.'));
  }
  let speaker = null;
  for (const line of lines) {
    if (line.type === 'message') {
      const { message } = line;
      const isNew = speaker !== message.authorId;
      speaker = message.authorId;
      nodes.push(
        lineNode(message.kind, message.author, message.sentAt, isNew,
          el('div', {},
            el('div', { className: 'said' }, ...withMentions(message.text)),
            message.lookups.length ? el('div', { className: 'direction' }, sentence(message.lookups)) : null)),
      );
    } else if (line.type === 'whisper') {
      const { from, to, text, sentAt } = line.whisper;
      speaker = null;
      const who = from.id === me.id ? `You, to ${to.name}` : `${from.name}, to you`;
      nodes.push(lineNode('whisper', who, sentAt, true, el('div', {}, el('div', { className: 'said' }, text), el('div', { className: 'direction' }, 'Whispered'))));
    } else if (line.type === 'draft') {
      speaker = null;
      line.reply.node = el('div', { className: 'line agent new-speaker' });
      fillDraft(line.reply);
      nodes.push(line.reply.node);
    } else {
      speaker = null;
      nodes.push(el('div', { className: 'line new-speaker' }, el('div', { className: 'direction' }, line.text)));
    }
  }
  $('transcript').replaceChildren(...nodes);
}

function renderTyping() {
  const names = [...(joined.get(currentId)?.typing.values() ?? [])];
  $('typing').textContent = names.length
    ? `${new Intl.ListFormat('en-GB').format(names)} ${names.length === 1 ? 'is' : 'are'} typing…`
    : '';
}

const isAtEnd = () => $('transcript').scrollHeight - $('transcript').scrollTop - $('transcript').clientHeight < 80;

const scrollToEnd = () => ($('transcript').scrollTop = $('transcript').scrollHeight);

// A phone keyboard or a longer draft shrinks the transcript. Keep the newest message in view.
let wasAtEnd = true;
$('transcript').addEventListener('scroll', () => (wasAtEnd = isAtEnd()));
new ResizeObserver(() => { if (wasAtEnd) scrollToEnd(); }).observe($('transcript'));

// Keep the clocks beside people's names right.
setInterval(renderSide, 30_000);
