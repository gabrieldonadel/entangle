import { EventEmitter, requireNativeModule } from 'expo-modules-core';

export type Preferences = {
  serverName: string;
  port: number;
  discoverable: boolean;
  sensitivity: number;
  naturalScroll: boolean;
  tapToClick: boolean;
  highlightPointer: boolean;
  openAtLogin: boolean;
  showMenuBarIcon: boolean;
  hideDockIcon: boolean;
};

export type PairingWindow = {
  code: string;
  token: string;
  expiresAt: number;
};

type NativeModuleType = {
  startServer(): Promise<{ port: number; serviceName: string; lanHost?: string }>;
  stopServer(): Promise<void>;
  sendToClient(clientId: string, text: string): Promise<void>;
  broadcast(text: string): Promise<void>;
  isAccessibilityTrusted(): boolean;
  promptAccessibility(): Promise<boolean>;
  getLanHost(): string | null;
  getTailscaleHost(): string | null;
  startPairing(): Promise<PairingWindow>;
  stopPairing(): Promise<void>;
  forgetAllPaired(): Promise<void>;
  disconnectClient(id: string): Promise<void>;
  forgetClient(id: string): Promise<void>;
  getClientNames(): Record<string, string>;
  setClientName(host: string, name: string | null): Promise<void>;
  isPairing(): boolean;
  getPreferences(): Preferences;
  setPreferences(patch: Partial<Preferences>): Promise<Preferences>;
  addListener(event: string): void;
  removeListeners(count: number): void;
};

const nativeModule = requireNativeModule<NativeModuleType>('EntangleServer');

export type ClientConnectedEvent = {
  id: string;
  host: string;
  /** Present when the datagram listener is up; goes into `welcome`. */
  udpPort?: number;
  udpToken?: string;
};
export type ClientDisconnectedEvent = { id: string };
export type ServerMessageEvent = { id: string; text: string; handledNatively: boolean };
/**
 * Inbound message counts for the last second, one entry per client. Pointer
 * moves are handled natively and never reach the `message` event, so this is
 * the only place the UI sees them.
 */
export type MessageStatsEvent = {
  clients: { id: string; count: number }[];
  total: number;
};
export type ServerErrorEvent = { message: string };
export type ServerReadyEvent = { port: number; serviceName: string; lanHost?: string };
export type AccessibilityChangedEvent = { trusted: boolean };
export type PairingStartedEvent = PairingWindow;
export type PairRejectedEvent = { id: string; host: string };
export type PreferencesChangedEvent = Preferences;

export type EntangleServerEvents = {
  clientConnected: (event: ClientConnectedEvent) => void;
  clientDisconnected: (event: ClientDisconnectedEvent) => void;
  message: (event: ServerMessageEvent) => void;
  messageStats: (event: MessageStatsEvent) => void;
  error: (event: ServerErrorEvent) => void;
  serverReady: (event: ServerReadyEvent) => void;
  accessibilityChanged: (event: AccessibilityChangedEvent) => void;
  pairingStarted: (event: PairingStartedEvent) => void;
  pairingStopped: () => void;
  pairingExpired: () => void;
  pairRejected: (event: PairRejectedEvent) => void;
  preferencesChanged: (event: PreferencesChangedEvent) => void;
};

export const eventEmitter = new EventEmitter<EntangleServerEvents>(nativeModule as any);

export function startServer() {
  return nativeModule.startServer();
}

export function stopServer() {
  return nativeModule.stopServer();
}

export function sendToClient(clientId: string, text: string) {
  return nativeModule.sendToClient(clientId, text);
}

export function broadcast(text: string) {
  return nativeModule.broadcast(text);
}

export function isAccessibilityTrusted() {
  return nativeModule.isAccessibilityTrusted();
}

export function promptAccessibility() {
  return nativeModule.promptAccessibility();
}

export function getLanHost(): string | null {
  return nativeModule.getLanHost();
}

/** The Mac's Tailscale address, or null when Tailscale is off. */
export function getTailscaleHost(): string | null {
  return nativeModule.getTailscaleHost();
}

export function startPairing() {
  return nativeModule.startPairing();
}

export function stopPairing() {
  return nativeModule.stopPairing();
}

export function forgetAllPaired() {
  return nativeModule.forgetAllPaired();
}

export function disconnectClient(id: string) {
  return nativeModule.disconnectClient(id);
}

export function forgetClient(id: string) {
  return nativeModule.forgetClient(id);
}

export function getClientNames(): Record<string, string> {
  return nativeModule.getClientNames();
}

export function setClientName(host: string, name: string | null) {
  return nativeModule.setClientName(host, name);
}

export function isPairing() {
  return nativeModule.isPairing();
}

export function getPreferences() {
  return nativeModule.getPreferences();
}

export function setPreferences(patch: Partial<Preferences>) {
  return nativeModule.setPreferences(patch);
}

export default {
  startServer,
  stopServer,
  sendToClient,
  broadcast,
  isAccessibilityTrusted,
  promptAccessibility,
  getLanHost,
  getTailscaleHost,
  startPairing,
  stopPairing,
  forgetAllPaired,
  disconnectClient,
  forgetClient,
  getClientNames,
  setClientName,
  isPairing,
  getPreferences,
  setPreferences,
  eventEmitter,
};
