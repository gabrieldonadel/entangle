import { DEFAULT_PORT, isTailscaleHost, parseAddress } from '@entangle/protocol';

describe('parseAddress', () => {
  it('fills in the default port', () => {
    expect(parseAddress(' 100.87.1.2 ')).toEqual({ host: '100.87.1.2', port: DEFAULT_PORT });
  });

  it('accepts names and an explicit port', () => {
    expect(parseAddress('My-Mac.tail1234.ts.net.:5000')).toEqual({
      host: 'my-mac.tail1234.ts.net',
      port: 5000,
    });
    expect(parseAddress('my-mac')).toEqual({ host: 'my-mac', port: DEFAULT_PORT });
  });

  it.each([
    '',
    '100.87.1',
    '100.87.1.256',
    '100.87..2',
    'my mac',
    'mac/path',
    'user@mac',
    'mac:0',
    'mac:70000',
    'mac:',
  ])('rejects %p', (text) => {
    expect(parseAddress(text)).toBeNull();
  });
});

describe('isTailscaleHost', () => {
  it('knows the Tailscale range and MagicDNS names', () => {
    expect(isTailscaleHost('100.64.0.1')).toBe(true);
    expect(isTailscaleHost('100.127.255.254')).toBe(true);
    expect(isTailscaleHost('my-mac.tail1234.ts.net')).toBe(true);
    expect(isTailscaleHost('100.63.0.1')).toBe(false);
    expect(isTailscaleHost('100.128.0.1')).toBe(false);
    expect(isTailscaleHost('192.168.0.16')).toBe(false);
  });
});
