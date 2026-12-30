import { create } from 'zustand';

import EntangleServer, {
  type AccessibilityChangedEvent,
  type ClientConnectedEvent,
  type ClientDisconnectedEvent,
  type MessageStatsEvent,
  type PairingStartedEvent,
  type PairingWindow,
  type ServerErrorEvent,
  type ServerMessageEvent,
  type ServerReadyEvent,
  eventEmitter,
} from 'entangle-server';
import { decode, encode, PROTOCOL_VERSION } from '@entangle/protocol';
import type { Message, WelcomeMessage } from '@entangle/protocol';

import { foldMessageStats } from './stats';
import type { ClientInfo } from './stats';

export type { ClientInfo };


type ServerPhase = 'idle' | 'starting' | 'running' | 'paused' | 'error';

const SPARKLINE_LENGTH = 16;

interface ServerState {
  phase: ServerPhase;
  port: number | null;
  serviceName: string | null;
  lanHost: string | null;
  tailscaleHost: string | null;
  clients: Record<string, ClientInfo>;
  lastError: string | null;
  messageRate: number;
  rateHistory: number[];
  startedAt: number | null;
  uptimeSeconds: number;
  accessibilityTrusted: boolean;
  pairing: PairingWindow | null;
  /** Persisted user-given names keyed by remote host (IP). */
  clientNames: Record<string, string>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  requestAccessibility: () => Promise<boolean>;
  startPairing: () => Promise<void>;
  stopPairing: () => Promise<void>;
  forgetAllPaired: () => Promise<void>;
  disconnectClient: (id: string) => Promise<void>;
  forgetClient: (id: string) => Promise<void>;
  renameClient: (id: string, name: string | null) => Promise<void>;
}


export const useServerStore = create<ServerState>((set, get) => ({
  phase: 'idle',
  port: null,
  serviceName: null,
  lanHost: EntangleServer.getLanHost(),
  tailscaleHost: EntangleServer.getTailscaleHost(),
  clients: {},
  lastError: null,
  messageRate: 0,
  rateHistory: Array(SPARKLINE_LENGTH).fill(0),
  startedAt: null,
  uptimeSeconds: 0,
  accessibilityTrusted: EntangleServer.isAccessibilityTrusted(),
  pairing: null,
  clientNames: EntangleServer.getClientNames(),
  requestAccessibility: async () => {
    const trusted = await EntangleServer.promptAccessibility();
    set({ accessibilityTrusted: trusted });
    return trusted;
  },
  startPairing: async () => {
    const window = await EntangleServer.startPairing();
    set({ pairing: window });
  },
  stopPairing: async () => {
    await EntangleServer.stopPairing();
    set({ pairing: null });
  },
  forgetAllPaired: async () => {
    await EntangleServer.forgetAllPaired();
    set({ clients: {}, clientNames: {} });
  },
  disconnectClient: async (id: string) => {
    await EntangleServer.disconnectClient(id);
    // The native module emits clientDisconnected which prunes the entry.
  },
  forgetClient: async (id: string) => {
    const host = get().clients[id]?.host;
    await EntangleServer.forgetClient(id);
    if (host) {
      const next = { ...get().clientNames };
      delete next[normalizeHost(host)];
      set({ clientNames: next });
    }
  },
  renameClient: async (id: string, name: string | null) => {
    const host = get().clients[id]?.host;
    if (!host) return;
    const trimmed = name?.trim() || null;
    await EntangleServer.setClientName(host, trimmed);
    const key = normalizeHost(host);
    const next = { ...get().clientNames };
    if (trimmed) next[key] = trimmed;
    else delete next[key];
    set({ clientNames: next });
  },
  start: async () => {
    if (get().phase === 'starting' || get().phase === 'running') return;
    set({ phase: 'starting', lastError: null });
    try {
      const { port, serviceName, lanHost } = await EntangleServer.startServer();
      set({
        phase: 'running',
        port,
        serviceName,
        lanHost: lanHost ?? EntangleServer.getLanHost(),
        startedAt: Date.now(),
      });
    } catch (error: any) {
      set({ phase: 'error', lastError: error?.message ?? String(error) });
    }
  },
  stop: async () => {
    await EntangleServer.stopServer();
    set({
      phase: 'paused',
      port: null,
      serviceName: null,
      clients: {},
      messageRate: 0,
      rateHistory: Array(SPARKLINE_LENGTH).fill(0),
      startedAt: null,
      uptimeSeconds: 0,
    });
  },
}));

function applyStats(event: MessageStatsEvent) {
  const now = Date.now();
  useServerStore.setState((state) => ({
    ...foldMessageStats(state, event, now),
    // Tailscale can be turned on or off while the server runs.
    tailscaleHost: EntangleServer.getTailscaleHost(),
  }));
}

/** Strip the trailing `:port` so we key by IP/hostname only — must match
 * `PairingManager.normalize(host:)` on the Swift side. */
export function normalizeHost(host: string): string {
  const colon = host.lastIndexOf(':');
  return colon >= 0 ? host.slice(0, colon) : host;
}

export function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH === 0 ? `${d}d` : `${d}d ${remH}h`;
}

/** Datagram offers handed over by the native module, keyed by client id. */
const udpOffers = new Map<string, { port: number; token: string }>();

eventEmitter.addListener('clientConnected', (event: ClientConnectedEvent) => {
  const now = Date.now();
  if (event.udpPort != null && event.udpToken != null) {
    udpOffers.set(event.id, { port: event.udpPort, token: event.udpToken });
  }
  useServerStore.setState((state) => ({
    lastError: null,
    clients: {
      ...state.clients,
      [event.id]: {
        id: event.id,
        host: event.host,
        connectedAt: now,
        lastMessageAt: now,
        messageCount: 0,
        messageRate: 0,
      },
    },
  }));
  sendWelcome(event.id);
});

eventEmitter.addListener('clientDisconnected', (event: ClientDisconnectedEvent) => {
  udpOffers.delete(event.id);
  useServerStore.setState((state) => {
    const next = { ...state.clients };
    delete next[event.id];
    return { clients: next };
  });
});

// Only messages the native side did not handle arrive here — the handshake,
// pings and pairing. The hot path (pointer, scroll, keys, dock) stays in Swift.
eventEmitter.addListener('message', (event: ServerMessageEvent) => {
  const msg = decode(event.text);
  if (!msg) return;
  handleMessage(event.id, msg);
});

eventEmitter.addListener('messageStats', applyStats);

eventEmitter.addListener('error', (event: ServerErrorEvent) => {
  useServerStore.setState({ lastError: event.message });
});

eventEmitter.addListener('serverReady', (event: ServerReadyEvent) => {
  useServerStore.setState((state) => ({
    port: event.port,
    serviceName: event.serviceName,
    lanHost: event.lanHost ?? state.lanHost,
    phase: 'running',
    startedAt: state.startedAt ?? Date.now(),
  }));
});

eventEmitter.addListener('accessibilityChanged', (event: AccessibilityChangedEvent) => {
  useServerStore.setState({ accessibilityTrusted: event.trusted });
});

eventEmitter.addListener('pairingStarted', (event: PairingStartedEvent) => {
  useServerStore.setState({ pairing: event });
});

eventEmitter.addListener('pairingStopped', () => {
  useServerStore.setState({ pairing: null });
});

eventEmitter.addListener('pairingExpired', () => {
  useServerStore.setState({ pairing: null });
});

function handleMessage(clientId: string, msg: Message) {
  switch (msg.t) {
    case 'hello':
      sendWelcome(clientId);
      return;
    case 'ping':
      // Normally answered in Swift so the phone's round-trip measurement does
      // not include a lap through here. This is the fallback for a ping the
      // native dispatcher could not parse.
      EntangleServer.sendToClient(clientId, encode({ v: PROTOCOL_VERSION, t: 'pong', id: msg.id }));
      return;
    default:
      // Phases B–F handle the rest; for now we just log via the store counters.
      return;
  }
}

function sendWelcome(clientId: string) {
  const { serviceName, port } = useServerStore.getState();
  const caps = [
    'pointer',
    'scroll',
    'keyboard',
    // `k.key` accepts letter / digit / punctuation codes, so the phone can
    // route ⌘C through the key path instead of as plain text.
    'shortcuts',
    'dock',
    'gestures',
    'audio',
    'media',
    'wake',
    // The Mac reports its lock screen and will type the account password into
    // it, so the phone can offer a login screen instead of a dead trackpad.
    'lock',
    'diag',
  ];
  const udp = udpOffers.get(clientId);
  // Only advertise the datagram path when there is actually a listener behind
  // it — the phone falls back to this socket when the offer is absent.
  if (udp) {
    caps.push('udp');
  }
  const welcome: WelcomeMessage = {
    v: PROTOCOL_VERSION,
    t: 'welcome',
    server: {
      name: serviceName ?? 'entangle',
      version: '0.0.1',
      host: serviceName ?? '',
    },
    caps,
    ...(udp ? { udp } : null),
  };
  if (port != null) {
    EntangleServer.sendToClient(clientId, encode(welcome));
  }
}
