/** Every event that crosses the socket, in both directions. */

export type Person = {
  id: string;
  name: string;
  kind: 'person' | 'agent';
  mobile: boolean;
  /** IANA name such as "Europe/Budapest", reported by the browser. */
  timeZone: string | null;
};

export type Room = {
  id: string;
  name: string;
  /** null for the lobby, which nobody can remove. */
  ownerId: string | null;
  people: string[];
};

export type Message = {
  id: number;
  roomId: string;
  authorId: string;
  author: string;
  kind: 'person' | 'agent';
  text: string;
  sentAt: number;
  /** What the agent looked up before answering. Empty for people. */
  lookups: string[];
};

export type Whisper = {
  id: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
  text: string;
  sentAt: number;
};

/** Where an agent reply is going: a room, or one person's whispers. */
export type ReplyTarget = { roomId: string } | { whisper: true };

export type Failure = { ok: false; error: string; suggestion?: string };
export type Result<T = object> = ({ ok: true } & T) | Failure;
export type Ack<T = object> = (result: Result<T>) => void;

export type ClientToServer = {
  join: (
    input: { name: string; token?: string; mobile?: boolean; timeZone?: string },
    ack: Ack<{ me: Person; token: string; agentName: string | null; lobbyId: string }>,
  ) => void;
  createRoom: (input: { name: string }, ack: Ack<{ roomId: string }>) => void;
  joinRoom: (input: { roomId: string }, ack: Ack<{ messages: Message[] }>) => void;
  leaveRoom: (input: { roomId: string }, ack: Ack) => void;
  removeRoom: (input: { roomId: string }, ack: Ack) => void;
  send: (input: { roomId: string; text: string }, ack: Ack) => void;
  whisper: (input: { to: string; text: string }, ack: Ack) => void;
  typing: (input: { roomId: string; typing: boolean }, ack: Ack) => void;
  stopAgent: (input: { replyId: string }, ack: Ack) => void;
};

export type ServerToClient = {
  people: (people: Person[]) => void;
  rooms: (rooms: Room[]) => void;
  roomRemoved: (event: { roomId: string; name: string }) => void;
  message: (message: Message) => void;
  whisper: (whisper: Whisper) => void;
  notice: (event: { roomId: string; text: string }) => void;
  typing: (event: { roomId: string; personId: string; name: string; typing: boolean }) => void;
  agentStart: (event: { replyId: string } & ReplyTarget) => void;
  agentLookup: (event: { replyId: string; text: string }) => void;
  agentText: (event: { replyId: string; text: string }) => void;
  /** The reply is over. The finished text arrives as a message or whisper just before this. */
  agentEnd: (event: { replyId: string; error?: string }) => void;
};
