/*
 * The code an authenticator app shows for a two-factor secret, so tests can turn two-factor on and
 * sign in with it the way a person does.
 */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Bytes(text: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text.toUpperCase().replace(/=+$/, '')) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error(`not base32: ${char}`);
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/**
 * The 6-digit code an authenticator app shows now for this otpauth:// address (RFC 6238), or the
 * one `steps` periods of 30 seconds later (Better Auth also accepts the next period's code).
 */
export async function currentCode(totpURI: string, steps = 0): Promise<string> {
  const secret = /[?&]secret=([A-Z2-7]+)/i.exec(totpURI)?.[1];
  if (!secret) throw new Error(`no secret in ${totpURI}`);
  const key = await crypto.subtle.importKey(
    'raw',
    base32Bytes(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(Math.floor(Date.now() / 30_000) + steps));
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter.buffer));
  const offset = (mac[mac.length - 1] ?? 0) & 0xf;
  const number =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    ((mac[offset + 1] ?? 0) << 16) |
    ((mac[offset + 2] ?? 0) << 8) |
    (mac[offset + 3] ?? 0);
  return String(number % 1_000_000).padStart(6, '0');
}
