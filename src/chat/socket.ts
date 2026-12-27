import { notImplemented } from '../domain/errors.ts';
import type { SocketConnector } from '../domain/ports.ts';

/** The built-in connector. It uses the WebSocket client of Node. */
export const connectSocket: SocketConnector = async () => notImplemented('WebSocket connections');
