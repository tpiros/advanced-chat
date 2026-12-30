import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { createApp, type Options } from '../src/app.ts';
import type { Model, ToolCall, ToolResult } from '../src/model.ts';
import type { ClientToServer, ServerToClient } from '../src/protocol.ts';

type Client = Socket<ServerToClient, ClientToServer>;

/** One model turn: the text it says, then the tools it calls. */
export type Turn = { say?: string[]; call?: { name: string; args: Record<string, unknown> }[]; hang?: boolean; fail?: string };
export type Seen = { system: string; prompt: string; tools: string[]; results: ToolResult[][] };

/** A model that plays back a script and records what it was sent. */
export function scriptedModel(...scripts: Turn[][]): { model: Model; seen: Seen[] } {
  const seen: Seen[] = [];
  const model: Model = ({ system, prompt, tools }) => {
    const turns = scripts[seen.length] ?? [{ say: ['ok'] }];
    const record: Seen = { system, prompt, tools: tools.map((tool) => tool.name), results: [] };
    seen.push(record);
    let index = 0;
    return {
      async *turn(results, signal): AsyncGenerator<string, ToolCall[]> {
        record.results.push(results);
        const turn = turns[index++] ?? {};
        for (const text of turn.say ?? []) yield text;
        if (turn.fail) throw new Error(turn.fail);
        if (turn.hang) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        return (turn.call ?? []).map((call, n) => ({ id: `call-${index}-${n}`, ...call }));
      },
    };
  };
  return { model, seen };
}

export async function startServer(t: TestContext, options: Options = {}) {
  const app = createApp(options);
  await new Promise<void>((resolve) => app.http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const clients: Client[] = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const client of clients) client.disconnect();
    await app.close();
  };
  t.after(close);

  return {
    url,
    store: app.store,
    close,
    connect(): TestClient {
      const socket: Client = io(url, { transports: ['websocket'], forceNew: true });
      clients.push(socket);
      return new TestClient(socket);
    },
    async join(name: string, extra: object = {}) {
      const client = this.connect();
      const joined = await client.ask('join', { name, ...extra });
      if (!joined.ok) throw new Error(joined.error);
      return Object.assign(client, { id: joined.me.id as string, token: joined.token as string });
    },
  };
}

export class TestClient {
  socket: Client;
  #events: { event: string; data: any }[] = [];
  #waiting: { event: string; matches: (data: any) => boolean; resolve: (data: any) => void }[] = [];

  constructor(socket: Client) {
    this.socket = socket;
    socket.onAny((event: string, data: unknown) => {
      this.#events.push({ event, data });
      this.#waiting = this.#waiting.filter((waiter) => {
        if (waiter.event !== event || !waiter.matches(data)) return true;
        waiter.resolve(data);
        return false;
      });
    });
  }

  ask(event: keyof ClientToServer, input: unknown = {}): Promise<any> {
    return (this.socket as Socket).timeout(2000).emitWithAck(event, input);
  }

  all(event: keyof ServerToClient): any[] {
    return this.#events.filter((e) => e.event === event).map((e) => e.data);
  }

  /** The first matching event, whether it has already arrived or not. */
  see(event: keyof ServerToClient, matches: (data: any) => boolean = () => true): Promise<any> {
    const past = this.#events.find((e) => e.event === event && matches(e.data));
    if (past) return Promise.resolve(past.data);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No matching "${event}" event within 2 seconds`)), 2000);
      this.#waiting.push({ event, matches, resolve: (data) => (clearTimeout(timer), resolve(data)) });
    });
  }
}
