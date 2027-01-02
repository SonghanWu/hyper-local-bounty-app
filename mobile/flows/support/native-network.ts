/**
 * FLOW_NET=phone: the app's requests go the way they go on a phone, through the
 * build of axios that React Native gets and React Native's own XMLHttpRequest,
 * down to the native module. Only that last part is made here, out of Node's http.
 */
import http from 'http';

type Listener = (args: any[]) => void;

export function nativeNetwork() {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (type: string, ...args: any[]) => [...(listeners.get(type) ?? [])].forEach((listener) => listener(args));
  const requests = new Map<number, http.ClientRequest>();
  let last = 0;

  return {
    addListener(type: string, listener: Listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
      return { remove: () => listeners.get(type)!.delete(listener) };
    },
    sendRequest(
      method: string,
      _name: string | undefined,
      url: string,
      headers: Record<string, string>,
      data: unknown,
      _responseType: string,
      _incremental: boolean,
      timeout: number,
      onId: (id: number) => void,
    ) {
      if (data != null && typeof data !== 'string') throw new Error(`The app sent something other than text: ${data}`);
      const id = ++last;
      onId(id);
      let over = false;
      const end = (error: string | null, timedOut = false) => {
        if (over) return;
        over = true;
        requests.delete(id);
        emit('didCompleteNetworkResponse', id, error, timedOut);
      };
      const body = data == null ? undefined : Buffer.from(data as string);
      const request = http.request(url, { method, headers: { ...headers, ...(body && { 'content-length': body.length }) } }, (answer) => {
        const parts: Buffer[] = [];
        answer.on('data', (part) => parts.push(part));
        // Cut off in the middle
        answer.on('error', () => end('The network connection was lost.'));
        answer.on('end', () => {
          const given = Object.entries(answer.headers).map(([name, value]) => [
            name.replace(/(^|-)[a-z]/g, (letter) => letter.toUpperCase()),
            String(value),
          ]);
          emit('didReceiveNetworkResponse', id, answer.statusCode, Object.fromEntries(given), url);
          const text = Buffer.concat(parts).toString();
          if (text) emit('didReceiveNetworkData', id, text);
          end(null);
        });
      });
      request.on('error', () => end('Could not connect to the server.'));
      if (timeout) request.setTimeout(timeout, () => (end('The request timed out.', true), request.destroy()));
      requests.set(id, request);
      request.end(body);
    },
    abortRequest(id: number) {
      requests.get(id)?.destroy();
      requests.delete(id);
    },
    clearCookies: () => undefined,
  };
}

/** The same for the live connection: React Native's own WebSocket, on top of this. */
export function nativeWebSockets(emitter: { emit: (type: string, event: object) => void }) {
  // Only on a phone is the app given React Native's: here it has to be made out of something
  const { WebSocket: Link } = jest.requireActual('ws');
  const links = new Map<number, any>();
  return {
    connect(url: string, protocols: string[] | null, { headers }: { headers?: object }, id: number) {
      const link = new Link(url, protocols ?? [], { headers });
      links.set(id, link);
      let failed: string | null = null;
      link.on('open', () => emitter.emit('websocketOpen', { id, protocol: link.protocol }));
      link.on('message', (data: Buffer, binary: boolean) =>
        emitter.emit('websocketMessage', { id, type: binary ? 'binary' : 'text', data: data.toString(binary ? 'base64' : 'utf8') }),
      );
      link.on('error', (error: Error) => (failed = error.message));
      link.on('close', (code: number, reason: Buffer) => {
        links.delete(id);
        // Gone without a goodbye is a failure on a phone, with an 'error' of its own
        if (failed !== null || code === 1006) emitter.emit('websocketFailed', { id, message: failed ?? 'Socket is not connected' });
        else emitter.emit('websocketClosed', { id, code, reason: reason.toString(), clean: true });
      });
    },
    send: (text: string, id: number) => links.get(id)?.readyState === 1 && links.get(id).send(text),
    sendBinary: (data: string, id: number) => links.get(id)?.readyState === 1 && links.get(id).send(Buffer.from(data, 'base64')),
    ping: (id: number) => links.get(id)?.ping(),
    close: (code: number, reason: string, id: number) => links.get(id)?.close(code, reason),
    addListener: () => undefined,
    removeListeners: () => undefined,
  };
}
