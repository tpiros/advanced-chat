import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Message } from './protocol.ts';

export type StoredRoom = { id: string; name: string; ownerId: string | null };

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

type MessageRow = {
  id: number;
  room_id: string;
  author_id: string;
  author: string;
  kind: string;
  text: string;
  sent_at: number;
  lookups: string;
};

const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  roomId: row.room_id,
  authorId: row.author_id,
  author: row.author,
  kind: row.kind === 'agent' ? 'agent' : 'person',
  text: row.text,
  sentAt: row.sent_at,
  lookups: JSON.parse(row.lookups) as string[],
});

/** Rooms and their messages. Whispers are never written here. */
export class Store {
  #db: DatabaseSync;
  readonly lobbyId = 'lobby';

  constructor(path = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        owner_id TEXT REFERENCES users(id),
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        author_id TEXT NOT NULL,
        author TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        lookups TEXT NOT NULL DEFAULT '[]'
      ) STRICT;
      CREATE INDEX IF NOT EXISTS messages_by_room ON messages (room_id, id);
    `);
    this.#db
      .prepare('INSERT OR IGNORE INTO rooms VALUES (?, ?, ?, NULL, ?)')
      .run(this.lobbyId, 'Lobby', 'lobby', Date.now());
  }

  /** The user a token belongs to, or null if we never issued it. */
  userByToken(token: string): string | null {
    const row = this.#db.prepare('SELECT id FROM users WHERE token_hash = ?').get(hash(token));
    return row ? (row.id as string) : null;
  }

  createUser(): { id: string; token: string } {
    const user = { id: randomUUID(), token: randomBytes(32).toString('base64url') };
    this.#db.prepare('INSERT INTO users VALUES (?, ?)').run(user.id, hash(user.token));
    return user;
  }

  rooms(): StoredRoom[] {
    const rows = this.#db.prepare('SELECT id, name, owner_id FROM rooms ORDER BY created_at, rowid').all();
    return rows.map((r) => ({ id: r.id as string, name: r.name as string, ownerId: r.owner_id as string | null }));
  }

  room(id: string): StoredRoom | null {
    return this.rooms().find((room) => room.id === id) ?? null;
  }

  /** Returns null when another room already has the name, ignoring case. */
  createRoom(name: string, ownerId: string): StoredRoom | null {
    const id = randomUUID();
    const { changes } = this.#db
      .prepare('INSERT OR IGNORE INTO rooms VALUES (?, ?, ?, ?, ?)')
      .run(id, name, name.toLowerCase(), ownerId, Date.now());
    return changes ? { id, name, ownerId } : null;
  }

  removeRoom(id: string): void {
    this.#db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
  }

  addMessage(message: Omit<Message, 'id'>): Message {
    const { lastInsertRowid } = this.#db
      .prepare(
        'INSERT INTO messages (room_id, author_id, author, kind, text, sent_at, lookups) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        message.roomId,
        message.authorId,
        message.author,
        message.kind,
        message.text,
        message.sentAt,
        JSON.stringify(message.lookups),
      );
    return { ...message, id: Number(lastInsertRowid) };
  }

  /** The newest messages before an id, oldest first. */
  messages(roomId: string, limit: number, beforeId = Number.MAX_SAFE_INTEGER): Message[] {
    const rows = this.#db
      .prepare('SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
      .all(roomId, beforeId, limit) as MessageRow[];
    return rows.reverse().map(toMessage);
  }

  /** The newest messages containing the text, ignoring ASCII case, oldest first. */
  search(roomId: string, text: string, limit: number): Message[] {
    const pattern = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = this.#db
      .prepare(`SELECT * FROM messages WHERE room_id = ? AND text LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?`)
      .all(roomId, pattern, limit) as MessageRow[];
    return rows.reverse().map(toMessage);
  }

  close(): void {
    this.#db.close();
  }
}
