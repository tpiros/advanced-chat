import { randomUUID } from 'node:crypto';
import type { Server, Socket } from 'socket.io';
import { AGENT_ID, AgentError, type Agent } from './agent.ts';
import type { ClientToServer, Failure, Message, Person, ReplyTarget, Result, Room, ServerToClient } from './protocol.ts';
import type { Store } from './store.ts';

type ChatServer = Server<ClientToServer, ServerToClient>;
type ChatSocket = Socket<ClientToServer, ServerToClient>;

const HISTORY = 50;
const MAX_TEXT = 2000;
const MAX_ROOMS_OWNED = 5;
const MESSAGES_PER_WINDOW = 10;
const WINDOW_MS = 10_000;
const REPLY_TIMEOUT_MS = 90_000;
const MAX_WAITING_REPLIES = 3;
const WHISPER_MEMORY = 20;

/** A refusal whose message is shown to the person who asked. */
class Refusal extends Error {
  suggestion: string | undefined;
  constructor(message: string, suggestion?: string) {
    super(message);
    this.suggestion = suggestion;
  }
}

/** Someone online. The same person can have several tabs open. */
type Online = {
  person: Person;
  sockets: Map<string, { rooms: Set<string> }>;
  sentAt: number[];
  agentThread: { from: string; text: string }[];
};

type RunningReply = { controller: AbortController; mayStop: (userId: string) => boolean };

const nameKey = (name: string) => name.normalize('NFKC').toLowerCase();

function cleanName(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string') throw new Refusal(`Enter a ${what}.`);
  const name = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > max) throw new Refusal(`A ${what} needs 2 to ${max} characters.`);
  // A colon would break the w:NAME:MESSAGE whisper shortcut. Control and format characters can hide a copycat name.
  if (/[:\p{C}]/u.test(name)) throw new Refusal(`A ${what} can't contain colons or invisible characters.`);
  return name;
}

function cleanText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Refusal('Write a message first.');
  if (text.length > MAX_TEXT) throw new Refusal(`That message is ${text.length} characters long. The limit is ${MAX_TEXT}.`);
  return text;
}

function cleanTimeZone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export function startChat(io: ChatServer, store: Store, agent: Agent | null): { stop: () => Promise<void> } {
  const online = new Map<string, Online>();
  const replies = new Map<string, RunningReply>();
  /** Replies run one at a time per room and per whispering person. */
  const queues = new Map<string, { waiting: number; tail: Promise<void> }>();

  let stopping = false;

  const agentPerson: Person | null = agent && {
    id: AGENT_ID,
    name: agent.name,
    kind: 'agent',
    mobile: false,
    timeZone: null,
  };

  const inRoom = (userId: string, roomId: string) =>
    [...(online.get(userId)?.sockets.values() ?? [])].some((socket) => socket.rooms.has(roomId));

  const peopleIn = (roomId: string): Person[] => [
    ...(agentPerson ? [agentPerson] : []),
    ...[...online.values()].filter(({ person }) => inRoom(person.id, roomId)).map(({ person }) => person),
  ];

  const roomList = (): Room[] =>
    store.rooms().map((room) => ({
      ...room,
      people: peopleIn(room.id).filter((person) => person.kind === 'person').map((person) => person.id),
    }));

  const sendRooms = () => io.to('joined').emit('rooms', roomList());
  const sendPeople = () =>
    io.to('joined').emit('people', [...(agentPerson ? [agentPerson] : []), ...[...online.values()].map((o) => o.person)]);

  function freeName(name: string, userId: string | null): string | null {
    const taken = new Set([...online.values()].filter((o) => o.person.id !== userId).map((o) => nameKey(o.person.name)));
    if (agent) taken.add(nameKey(agent.name));
    if (!taken.has(nameKey(name))) return null;
    for (let n = 2; ; n++) {
      const candidate = `${name.slice(0, 20)} ${n}`;
      if (!taken.has(nameKey(candidate))) return candidate;
    }
  }

  function limitRate(user: Online): void {
    const now = Date.now();
    user.sentAt = user.sentAt.filter((time) => time > now - WINDOW_MS);
    if (user.sentAt.length >= MESSAGES_PER_WINDOW) throw new Refusal('You are sending messages too fast. Wait a few seconds.');
    user.sentAt.push(now);
  }

  /** Runs one agent reply after the ones already waiting in the same place. */
  function queueReply(
    key: string,
    target: ReplyTarget,
    channel: string,
    mayStop: RunningReply['mayStop'],
    write: (events: { text: (t: string) => void; lookup: (t: string) => void }, signal: AbortSignal) => Promise<string>,
    deliver: (text: string, lookups: string[]) => void,
  ): void {
    const queue = queues.get(key) ?? { waiting: 0, tail: Promise.resolve() };
    if (queue.waiting >= MAX_WAITING_REPLIES) {
      const replyId = randomUUID();
      io.to(channel).emit('agentStart', { replyId, ...target });
      io.to(channel).emit('agentEnd', {
        replyId,
        error: `${agent?.name} already has ${MAX_WAITING_REPLIES} replies to write here. Ask again in a moment.`,
      });
      return;
    }
    queue.waiting++;
    queues.set(key, queue);

    queue.tail = queue.tail.then(async () => {
      if (stopping) return;
      const replyId = randomUUID();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new AgentError(`${agent?.name} took too long to answer.`)), REPLY_TIMEOUT_MS);
      replies.set(replyId, { controller, mayStop });
      const lookups: string[] = [];
      let partial = '';
      let error: string | undefined;
      io.to(channel).emit('agentStart', { replyId, ...target });
      try {
        const text = await write(
          {
            text: (chunk) => {
              partial += chunk;
              io.to(channel).emit('agentText', { replyId, text: chunk });
            },
            lookup: (text) => {
              lookups.push(text);
              io.to(channel).emit('agentLookup', { replyId, text });
            },
          },
          controller.signal,
        );
        deliver(text, lookups);
      } catch (cause) {
        const reason: unknown = controller.signal.aborted ? controller.signal.reason : cause;
        if (reason instanceof AgentError) error = reason.message;
        else {
          console.error('Agent reply failed:', cause);
          error = `${agent?.name} couldn't answer. The server log has the details.`;
        }
        if (partial.trim()) deliver(`${partial.trim()}…`, lookups);
      } finally {
        clearTimeout(timeout);
        replies.delete(replyId);
        io.to(channel).emit('agentEnd', { replyId, ...(error ? { error } : {}) });
        if (--queue.waiting === 0) queues.delete(key);
      }
    });
  }

  function answerInRoom(message: Message, roomName: string): void {
    if (!agent) return;
    queueReply(
      `room:${message.roomId}`,
      { roomId: message.roomId },
      `room:${message.roomId}`,
      (userId) => inRoom(userId, message.roomId),
      (events, signal) =>
        agent.replyInRoom(message, { name: roomName, people: () => peopleIn(message.roomId) }, events, signal),
      (text, lookups) => {
        if (!store.room(message.roomId)) return;
        const reply = store.addMessage({
          roomId: message.roomId,
          authorId: AGENT_ID,
          author: agent.name,
          kind: 'agent',
          text,
          sentAt: Date.now(),
          lookups,
        });
        io.to(`room:${message.roomId}`).emit('message', reply);
      },
    );
  }

  function answerWhisper(user: Online): void {
    if (!agent || !agentPerson) return;
    const { person, agentThread } = user;
    queueReply(
      `whisper:${person.id}`,
      { whisper: true },
      `user:${person.id}`,
      (userId) => userId === person.id,
      (events, signal) => agent.replyToWhisper(person.name, [...agentThread], events, signal),
      (text) => {
        agentThread.push({ from: agent.name, text });
        agentThread.splice(0, agentThread.length - WHISPER_MEMORY);
        io.to(`user:${person.id}`).emit('whisper', {
          id: randomUUID(),
          from: { id: AGENT_ID, name: agent.name },
          to: { id: person.id, name: person.name },
          text,
          sentAt: Date.now(),
        });
      },
    );
  }

  io.on('connection', (socket: ChatSocket) => {
    let userId: string | null = null;

    const me = (): Online => {
      const user = userId ? online.get(userId) : undefined;
      if (!user) throw new Refusal('Join the chat first.');
      return user;
    };

    /** The room, but only if this tab is in it. */
    const myRoom = (roomId: unknown) => {
      const room = typeof roomId === 'string' ? store.room(roomId) : null;
      if (!room) throw new Refusal('That room no longer exists.');
      if (!me().sockets.get(socket.id)?.rooms.has(room.id)) throw new Refusal(`Join ${room.name} first.`);
      return room;
    };

    /**
     * Registers a handler. Clients can send anything, so handlers get an
     * untyped record and the ack only runs if it really is a function.
     */
    const on = (event: keyof ClientToServer, handler: (input: Record<string, unknown>) => object | void) => {
      const listener = (input: unknown, ack: unknown) => {
        const answer = (result: Result) => {
          if (typeof ack === 'function') ack(result);
        };
        try {
          const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
          answer({ ok: true, ...handler(record) });
        } catch (error) {
          if (!(error instanceof Refusal)) console.error(`${event} failed:`, error);
          const failure: Failure = {
            ok: false,
            error: error instanceof Refusal ? error.message : 'Something broke on the server. The log has the details.',
          };
          if (error instanceof Refusal && error.suggestion) failure.suggestion = error.suggestion;
          answer(failure);
        }
      };
      (socket as Socket).on(event, listener);
    };

    const exitRoom = (user: Online, roomId: string) => {
      user.sockets.get(socket.id)?.rooms.delete(roomId);
      void socket.leave(`room:${roomId}`);
      if (inRoom(user.person.id, roomId)) return;
      const { id, name } = user.person;
      io.to(`room:${roomId}`).emit('typing', { roomId, personId: id, name, typing: false });
      io.to(`room:${roomId}`).emit('notice', { roomId, text: `${name} left.` });
    };

    on('join', (input) => {
      if (userId) throw new Refusal('You have already joined.');
      const name = cleanName(input.name, 'name', 24);
      const knownId = typeof input.token === 'string' ? store.userByToken(input.token) : null;
      const suggestion = freeName(name, knownId);
      if (suggestion) throw new Refusal(`Someone called ${name} is already here.`, suggestion);

      const user = knownId ? { id: knownId, token: input.token as string } : store.createUser();
      userId = user.id;
      const person: Person = {
        id: user.id,
        name,
        kind: 'person',
        mobile: input.mobile === true,
        timeZone: cleanTimeZone(input.timeZone),
      };
      const existing = online.get(user.id);
      if (existing) existing.person = person;
      else online.set(user.id, { person, sockets: new Map(), sentAt: [], agentThread: [] });
      me().sockets.set(socket.id, { rooms: new Set() });
      void socket.join(['joined', `user:${user.id}`]);
      sendPeople();
      socket.emit('rooms', roomList());
      return { me: person, token: user.token, agentName: agent?.name ?? null, lobbyId: store.lobbyId };
    });

    on('createRoom', (input) => {
      const user = me();
      const name = cleanName(input.name, 'room name', 40);
      if (store.rooms().filter((room) => room.ownerId === user.person.id).length >= MAX_ROOMS_OWNED) {
        throw new Refusal(`You already own ${MAX_ROOMS_OWNED} rooms. Remove one first.`);
      }
      const room = store.createRoom(name, user.person.id);
      if (!room) throw new Refusal(`There is already a room called ${name}.`);
      sendRooms();
      return { roomId: room.id };
    });

    on('joinRoom', (input) => {
      const user = me();
      const room = typeof input.roomId === 'string' ? store.room(input.roomId) : null;
      if (!room) throw new Refusal('That room no longer exists.');
      const wasInRoom = inRoom(user.person.id, room.id);
      user.sockets.get(socket.id)?.rooms.add(room.id);
      if (!wasInRoom) {
        io.to(`room:${room.id}`).emit('notice', { roomId: room.id, text: `${user.person.name} joined.` });
        sendRooms();
      }
      void socket.join(`room:${room.id}`);
      return { messages: store.messages(room.id, HISTORY) };
    });

    on('leaveRoom', (input) => {
      const room = myRoom(input.roomId);
      exitRoom(me(), room.id);
      sendRooms();
    });

    on('removeRoom', (input) => {
      const user = me();
      const room = typeof input.roomId === 'string' ? store.room(input.roomId) : null;
      if (!room) throw new Refusal('That room no longer exists.');
      if (room.ownerId !== user.person.id) throw new Refusal('Only the person who created a room can remove it.');
      store.removeRoom(room.id);
      for (const other of online.values()) for (const tab of other.sockets.values()) tab.rooms.delete(room.id);
      io.to(`room:${room.id}`).emit('roomRemoved', { roomId: room.id, name: room.name });
      io.in(`room:${room.id}`).socketsLeave(`room:${room.id}`);
      sendRooms();
    });

    on('send', (input) => {
      const user = me();
      const room = myRoom(input.roomId);
      const text = cleanText(input.text);
      limitRate(user);
      const { id, name } = user.person;
      const message = store.addMessage({
        roomId: room.id,
        authorId: id,
        author: name,
        kind: 'person',
        text,
        sentAt: Date.now(),
        lookups: [],
      });
      socket.to(`room:${room.id}`).emit('typing', { roomId: room.id, personId: id, name, typing: false });
      io.to(`room:${room.id}`).emit('message', message);
      if (agent?.isMentionedIn(text)) answerInRoom(message, room.name);
    });

    on('whisper', (input) => {
      const user = me();
      const text = cleanText(input.text);
      const to = input.to === AGENT_ID ? agentPerson : online.get(String(input.to))?.person;
      if (!to) throw new Refusal('That person has gone offline.');
      if (to.id === user.person.id) throw new Refusal("You can't whisper to yourself.");
      limitRate(user);
      io.to([`user:${to.id}`, `user:${user.person.id}`]).emit('whisper', {
        id: randomUUID(),
        from: { id: user.person.id, name: user.person.name },
        to: { id: to.id, name: to.name },
        text,
        sentAt: Date.now(),
      });
      if (to.id === AGENT_ID) {
        user.agentThread.push({ from: user.person.name, text });
        user.agentThread.splice(0, user.agentThread.length - WHISPER_MEMORY);
        answerWhisper(user);
      }
    });

    on('typing', (input) => {
      const room = myRoom(input.roomId);
      const { id, name } = me().person;
      socket.to(`room:${room.id}`).emit('typing', { roomId: room.id, personId: id, name, typing: input.typing === true });
    });

    on('stopAgent', (input) => {
      const user = me();
      const reply = replies.get(String(input.replyId));
      if (!reply?.mayStop(user.person.id)) throw new Refusal('That reply has already finished.');
      reply.controller.abort(new AgentError(`${user.person.name} stopped ${agent?.name}.`));
    });

    socket.on('disconnect', () => {
      const user = userId ? online.get(userId) : undefined;
      if (!user) return;
      for (const roomId of [...(user.sockets.get(socket.id)?.rooms ?? [])]) exitRoom(user, roomId);
      user.sockets.delete(socket.id);
      if (user.sockets.size === 0) online.delete(user.person.id);
      sendPeople();
      sendRooms();
    });
  });

  return {
    /** Cuts running replies short and waits until what they had written is saved. */
    stop: async () => {
      stopping = true;
      for (const { controller } of replies.values()) controller.abort(new AgentError('The server is shutting down.'));
      await Promise.all([...queues.values()].map((queue) => queue.tail));
    },
  };
}
