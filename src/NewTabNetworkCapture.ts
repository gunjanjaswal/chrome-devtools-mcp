/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CDPSessionEvent,
  type Browser,
  type CDPSession,
  type HTTPRequest,
  type HTTPResponse,
  type Protocol,
} from './third_party/browser.js';
import type {Logger} from './types.js';

/**
 * Captures the network requests a page makes before Puppeteer surfaces that
 * page to us.
 *
 * When a tab is opened programmatically (`window.open`, `target=_blank`,
 * `ctrl-click`) its first navigation, and any requests that navigation kicks
 * off, happen before `Browser`'s `targetcreated` event resolves a Puppeteer
 * `Page`. The per-page `NetworkCollector` only subscribes once that `Page`
 * exists, so those early requests are lost (see
 * https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/2395).
 *
 * To see them we attach to new targets the moment Chrome creates them, while
 * they are still paused at the debugger (`waitForDebuggerOnStart`), enable the
 * Network domain, and buffer the raw CDP events. When the `McpPage` later
 * initializes its `NetworkCollector` it drains the buffer for its target and
 * seeds the collector, so the missed requests show up alongside the live ones.
 *
 * This runs on its own browser-level CDP session, a second auto-attacher that
 * is independent of the one Puppeteer manages, so it does not disturb
 * Puppeteer's own target handling. The sequence mirrors the one Lighthouse uses
 * in its target manager (vendored under `src/third_party`).
 */

/** A single hop of a request (the initial request plus any redirect hops). */
interface Hop {
  requestId: string;
  url: string;
  method: string;
  requestHeaders: Record<string, string>;
  postData?: string;
  hasPostData: boolean;
  resourceType: string;
  initiator?: Protocol.Network.Initiator;
  isNavigationRequest: boolean;
  status?: number;
  responseHeaders?: Record<string, string>;
  errorText?: string;
}

interface Chain {
  hops: Hop[];
  /** True once the final hop has a response, a failure, or finished loading. */
  done: boolean;
}

interface TargetCapture {
  session: CDPSession;
  /** Keyed by CDP request id. */
  chains: Map<string, Chain>;
  /** Stop buffering new requests once the Puppeteer collector has taken over. */
  drained: boolean;
}

function lowerCaseHeaders(
  headers: Protocol.Network.Headers | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }
  for (const [name, value] of Object.entries(headers)) {
    result[name] = String(value);
  }
  return result;
}

export class NewTabNetworkCapture {
  #logger?: Logger;
  #rootSession?: CDPSession;
  /** Keyed by CDP target id. */
  #targets = new Map<string, TargetCapture>();
  #disposed = false;

  constructor(logger?: Logger) {
    this.#logger = logger;
  }

  async start(browser: Browser): Promise<void> {
    if (this.#rootSession) {
      return;
    }
    const session = await browser.target().createCDPSession();
    this.#rootSession = session;
    session.on(CDPSessionEvent.SessionAttached, this.#onSessionAttached);
    await session.send('Target.setAutoAttach', {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: true,
    });
  }

  #onSessionAttached = (child: CDPSession): void => {
    void this.#setUpChildSession(child);
  };

  async #setUpChildSession(child: CDPSession): Promise<void> {
    // Recurse into nested targets (e.g. OOPIFs). Any target this auto-attacher
    // pauses must be released by this auto-attacher, so every child needs its
    // own `SessionAttached` listener.
    child.on(CDPSessionEvent.SessionAttached, this.#onSessionAttached);
    let isPage = false;
    let targetId: string | undefined;
    try {
      const {targetInfo} = await child.send('Target.getTargetInfo');
      targetId = targetInfo.targetId;
      isPage = targetInfo.type === 'page';
      if (isPage && targetId && !this.#targets.has(targetId)) {
        const capture: TargetCapture = {
          session: child,
          chains: new Map(),
          drained: false,
        };
        this.#targets.set(targetId, capture);
        this.#listen(capture);
        await child.send('Network.enable');
      }
      // Keep attaching to nested targets (e.g. OOPIFs) so their requests are
      // paused and released too.
      await child.send('Target.setAutoAttach', {
        autoAttach: true,
        flatten: true,
        waitForDebuggerOnStart: true,
      });
    } catch (err) {
      this.#logger?.(
        'NewTabNetworkCapture: failed to set up child session',
        err,
      );
    } finally {
      // Always release the target, even for types we do not track, otherwise
      // it stays paused forever.
      try {
        await child.send('Runtime.runIfWaitingForDebugger');
      } catch {
        // The target may already be gone.
      }
    }
  }

  #listen(capture: TargetCapture): void {
    const {session} = capture;

    session.on(
      'Network.requestWillBeSent',
      (event: Protocol.Network.RequestWillBeSentEvent) => {
        if (capture.drained) {
          return;
        }
        let chain = capture.chains.get(event.requestId);
        if (!chain) {
          chain = {hops: [], done: false};
          capture.chains.set(event.requestId, chain);
        }
        // A `redirectResponse` means the previous hop on this request id
        // completed with a redirect; record its response before the new hop.
        if (event.redirectResponse) {
          const previous = chain.hops[chain.hops.length - 1];
          if (previous && previous.status === undefined) {
            previous.status = event.redirectResponse.status;
            previous.responseHeaders = lowerCaseHeaders(
              event.redirectResponse.headers,
            );
          }
        }
        chain.hops.push({
          requestId: event.requestId,
          url: event.request.url,
          method: event.request.method,
          requestHeaders: lowerCaseHeaders(event.request.headers),
          postData: event.request.postData,
          hasPostData:
            event.request.hasPostData ?? Boolean(event.request.postData),
          resourceType: (event.type ?? 'other').toLowerCase(),
          initiator: event.initiator,
          isNavigationRequest: event.requestId === event.loaderId,
        });
      },
    );

    session.on(
      'Network.responseReceived',
      (event: Protocol.Network.ResponseReceivedEvent) => {
        const chain = capture.chains.get(event.requestId);
        const hop = chain?.hops[chain.hops.length - 1];
        if (hop && hop.status === undefined) {
          hop.status = event.response.status;
          hop.responseHeaders = lowerCaseHeaders(event.response.headers);
        }
      },
    );

    session.on(
      'Network.loadingFailed',
      (event: Protocol.Network.LoadingFailedEvent) => {
        const chain = capture.chains.get(event.requestId);
        const hop = chain?.hops[chain.hops.length - 1];
        if (hop) {
          hop.errorText = event.errorText;
        }
        if (chain) {
          chain.done = true;
        }
      },
    );

    session.on(
      'Network.loadingFinished',
      (event: Protocol.Network.LoadingFinishedEvent) => {
        const chain = capture.chains.get(event.requestId);
        if (chain) {
          chain.done = true;
        }
      },
    );
  }

  /**
   * Returns the requests captured for a target before its Puppeteer `Page`
   * existed, as objects that implement the subset of the `HTTPRequest` API that
   * the network tools read. After draining, the capture stops buffering new
   * requests for the target: the per-page `NetworkCollector` owns them from
   * here on.
   */
  drainForTarget(targetId: string): HTTPRequest[] {
    const capture = this.#targets.get(targetId);
    if (!capture) {
      return [];
    }
    capture.drained = true;
    const requests: HTTPRequest[] = [];
    for (const chain of capture.chains.values()) {
      const chainRequests: HTTPRequest[] = [];
      for (const hop of chain.hops) {
        chainRequests.push(
          new SyntheticHttpRequest(
            hop,
            chainRequests,
            capture.session,
          ) as unknown as HTTPRequest,
        );
      }
      requests.push(...chainRequests);
    }
    return requests;
  }

  forgetTarget(targetId: string): void {
    this.#targets.delete(targetId);
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#targets.clear();
    if (this.#rootSession) {
      this.#rootSession.off(
        CDPSessionEvent.SessionAttached,
        this.#onSessionAttached,
      );
      // Detach our auto-attacher; ignore errors if the browser is gone.
      this.#rootSession
        .send('Target.setAutoAttach', {
          autoAttach: false,
          flatten: true,
          waitForDebuggerOnStart: false,
        })
        .catch(() => {});
      this.#rootSession = undefined;
    }
  }
}

/**
 * A minimal `HTTPRequest` stand-in backed by buffered CDP data. It implements
 * only the methods the network formatter and tools read. `frame()` returns
 * `null`, which is safe: the collector's navigation bucketing identity-compares
 * frames, so a seeded request is simply never mistaken for a live navigation
 * boundary.
 */
class SyntheticHttpRequest {
  /** Internal CDP id, read by the response-body correlation path. */
  readonly id: string;
  #hop: Hop;
  #chain: HTTPRequest[];
  #session: CDPSession;

  constructor(hop: Hop, chain: HTTPRequest[], session: CDPSession) {
    this.id = hop.requestId;
    this.#hop = hop;
    this.#chain = chain;
    this.#session = session;
  }

  url(): string {
    return this.#hop.url;
  }

  method(): string {
    return this.#hop.method;
  }

  headers(): Record<string, string> {
    return this.#hop.requestHeaders;
  }

  resourceType(): string {
    return this.#hop.resourceType;
  }

  initiator(): Protocol.Network.Initiator | undefined {
    return this.#hop.initiator;
  }

  isNavigationRequest(): boolean {
    return this.#hop.isNavigationRequest;
  }

  frame(): null {
    return null;
  }

  hasPostData(): boolean {
    return this.#hop.hasPostData;
  }

  postData(): string | undefined {
    return this.#hop.postData;
  }

  async fetchPostData(): Promise<string | undefined> {
    return this.#hop.postData;
  }

  async content(): Promise<Uint8Array> {
    const data = this.#hop.postData;
    return data ? Buffer.from(data) : Buffer.alloc(0);
  }

  failure(): {errorText: string} | null {
    return this.#hop.errorText ? {errorText: this.#hop.errorText} : null;
  }

  redirectChain(): HTTPRequest[] {
    return this.#chain;
  }

  response(): HTTPResponse | null {
    if (this.#hop.status === undefined) {
      return null;
    }
    return new SyntheticHttpResponse(
      this.#hop,
      this.#session,
    ) as unknown as HTTPResponse;
  }
}

class SyntheticHttpResponse {
  #hop: Hop;
  #session: CDPSession;

  constructor(hop: Hop, session: CDPSession) {
    this.#hop = hop;
    this.#session = session;
  }

  status(): number {
    return this.#hop.status ?? 0;
  }

  headers(): Record<string, string> {
    return this.#hop.responseHeaders ?? {};
  }

  async buffer(): Promise<Buffer> {
    try {
      const {body, base64Encoded} = await this.#session.send(
        'Network.getResponseBody',
        {requestId: this.#hop.requestId},
      );
      return Buffer.from(body, base64Encoded ? 'base64' : 'utf8');
    } catch {
      // The body may no longer be available once the request has completed.
      return Buffer.alloc(0);
    }
  }
}
