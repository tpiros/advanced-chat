import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { Agent } from './agent.ts';
import { startChat } from './chat.ts';
import type { Model } from './model.ts';
import type { ClientToServer, ServerToClient } from './protocol.ts';
import { Store } from './store.ts';

export type Options = {
  databasePath?: string;
  agent?: { name: string; model: Model; repliesPerHour: number } | null;
};

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export function createApp(options: Options = {}) {
  const store = new Store(options.databasePath);
  const agent = options.agent ? new Agent({ ...options.agent, store }) : null;

  const app = express();
  app.disable('x-powered-by');
  app.use((_request, response, next) => {
    response.set({
      'Content-Security-Policy':
        "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  app.use(express.static(path('../public')));
  app.use('/font', express.static(path('../node_modules/@fontsource-variable/atkinson-hyperlegible-next')));

  const http = createServer(app);
  const io = new Server<ClientToServer, ServerToClient>(http, { maxHttpBufferSize: 32_768 });
  const chat = startChat(io, store, agent);

  return {
    http,
    store,
    async close() {
      await chat.stop();
      await io.close();
      store.close();
    },
  };
}
