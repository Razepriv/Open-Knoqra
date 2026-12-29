/*
 * A software passkey for tests: an ES256 key pair that answers the server's WebAuthn challenges
 * the way a phone or a laptop does (attestation "none"), so the server's signature, origin,
 * relying-party and user-verification checks all run for real. Also the steps the Desk takes to
 * add one and to sign in with one.
 */
import { expect } from 'vitest';
import { api, BASE, cookieHeader, PASSWORD } from './helpers';

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_BACKUP_ELIGIBLE = 0x08;
const FLAG_BACKED_UP = 0x10;
const FLAG_ATTESTED_DATA = 0x40;

export function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function uint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

/** CBOR, only the parts WebAuthn needs: integers, text, bytes and maps. */
type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function cborHead(major: number, length: number): number[] {
  const type = major << 5;
  if (length < 24) return [type | length];
  if (length < 0x100) return [type | 24, length];
  if (length < 0x10000) return [type | 25, length >> 8, length & 0xff];
  return [
    type | 26,
    (length >>> 24) & 0xff,
    (length >> 16) & 0xff,
    (length >> 8) & 0xff,
    length & 0xff,
  ];
}

function cbor(value: Cbor): Uint8Array {
  if (typeof value === 'number') {
    return new Uint8Array(value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value));
  }
  if (typeof value === 'string') {
    const bytes = utf8(value);
    return concat(new Uint8Array(cborHead(3, bytes.length)), bytes);
  }
  if (value instanceof Uint8Array) return concat(new Uint8Array(cborHead(2, value.length)), value);
  const entries = [...value.entries()].flatMap(([key, item]) => [cbor(key), cbor(item)]);
  return concat(new Uint8Array(cborHead(5, value.size)), ...entries);
}

/** One DER INTEGER from a big-endian unsigned number, as ECDSA signatures carry r and s. */
function derInteger(bytes: Uint8Array): number[] {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const body = Array.from(bytes.slice(start));
  if ((body[0] ?? 0) & 0x80) body.unshift(0);
  return [0x02, body.length, ...body];
}

/** WebCrypto signs ECDSA as r || s; WebAuthn sends the DER sequence. */
function derSignature(raw: Uint8Array): Uint8Array {
  const r = derInteger(raw.slice(0, 32));
  const s = derInteger(raw.slice(32));
  return new Uint8Array([0x30, r.length + s.length, ...r, ...s]);
}

export interface PasskeyOptions {
  challenge: string;
  rp?: { id?: string; name?: string };
  user?: { id: string; name: string; displayName: string };
  authenticatorSelection?: { residentKey?: string; userVerification?: string };
  userVerification?: string;
  allowCredentials?: { id: string }[];
}

export interface CeremonyChoices {
  /** False for an authenticator that only checks presence (a tap), not Face ID or a PIN. */
  userVerified?: boolean;
  /** The page origin the browser reports. */
  origin?: string;
  /** The relying party the authenticator signs for. */
  rpId?: string;
}

/** A passkey stored on a test "device". */
export class SoftPasskey {
  readonly credentialId = crypto.getRandomValues(new Uint8Array(32));
  private counter = 0;

  private constructor(private readonly keys: CryptoKeyPair) {}

  static async create(): Promise<SoftPasskey> {
    const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    return new SoftPasskey(keys);
  }

  get id(): string {
    return base64url(this.credentialId);
  }

  private async coseKey(): Promise<Uint8Array> {
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey('raw', this.keys.publicKey)) as ArrayBuffer,
    );
    return cbor(
      new Map<Cbor, Cbor>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, raw.slice(1, 33)],
        [-3, raw.slice(33, 65)],
      ]),
    );
  }

  private flags(userVerified: boolean, extra = 0): Uint8Array {
    const uv = userVerified ? FLAG_USER_VERIFIED : 0;
    return new Uint8Array([FLAG_USER_PRESENT | uv | FLAG_BACKUP_ELIGIBLE | FLAG_BACKED_UP | extra]);
  }

  /** The browser's answer to `navigator.credentials.create` for these options. */
  async register(options: PasskeyOptions, choices: CeremonyChoices = {}) {
    const rpId = choices.rpId ?? options.rp?.id ?? 'localhost';
    const clientData = utf8(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: choices.origin ?? BASE,
        crossOrigin: false,
      }),
    );
    const idLength = new Uint8Array([
      this.credentialId.length >> 8,
      this.credentialId.length & 0xff,
    ]);
    const authData = concat(
      await sha256(utf8(rpId)),
      this.flags(choices.userVerified ?? true, FLAG_ATTESTED_DATA),
      uint32(this.counter),
      new Uint8Array(16), // AAGUID: all zero, as Apple and most platforms send under "none"
      idLength,
      this.credentialId,
      await this.coseKey(),
    );
    const attestation = cbor(
      new Map<Cbor, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: base64url(clientData),
        attestationObject: base64url(attestation),
        transports: ['internal', 'hybrid'],
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }

  /** The browser's answer to `navigator.credentials.get` for these options. */
  async authenticate(options: PasskeyOptions, choices: CeremonyChoices = {}) {
    this.counter += 1;
    const rpId = choices.rpId ?? 'localhost';
    const clientData = utf8(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: options.challenge,
        origin: choices.origin ?? BASE,
        crossOrigin: false,
      }),
    );
    const authData = concat(
      await sha256(utf8(rpId)),
      this.flags(choices.userVerified ?? true),
      uint32(this.counter),
    );
    const signed = concat(authData, await sha256(clientData));
    const raw = new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.keys.privateKey, signed),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: base64url(clientData),
        authenticatorData: base64url(authData),
        signature: base64url(derSignature(raw)),
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
}

/** Joins cookie headers, a later cookie of the same name replacing an earlier one. */
export function mergeCookies(...headers: string[]): string {
  const jar = new Map<string, string>();
  for (const header of headers) {
    for (const pair of header.split('; ')) {
      const name = pair.split('=')[0];
      if (name) jar.set(name, pair);
    }
  }
  return [...jar.values()].join('; ');
}

export function authGet(path: string, cookie = ''): Promise<Response> {
  return api(path, { headers: cookie ? { cookie } : {} });
}

export function authPost(path: string, cookie: string, body: unknown): Promise<Response> {
  return api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

/** The error code of a Better Auth answer, or null. */
export async function errorCode(response: Response): Promise<string | null> {
  const body = (await response.clone().json()) as { code?: string } | null;
  return body?.code ?? null;
}

/** Types the password again in Settings, Security: opens adding one passkey for this session. */
export function confirmPassword(cookie: string, password = PASSWORD): Promise<Response> {
  return authPost('/api/auth/passkey/confirm-password', cookie, { password });
}

/** Asks for the options of a new passkey. Returns the answer and the cookies to send back. */
export async function registrationOptions(
  cookie: string,
): Promise<{ response: Response; cookie: string; options: PasskeyOptions | null }> {
  const response = await authGet('/api/auth/passkey/generate-register-options', cookie);
  const options = response.status === 200 ? ((await response.json()) as PasskeyOptions) : null;
  return { response, cookie: mergeCookies(cookie, cookieHeader(response)), options };
}

/**
 * Adds `device` to the account signed in with `cookie`, as Settings, Security does: the password,
 * the options, the device's answer. Returns the final answer.
 */
export async function addPasskey(
  cookie: string,
  device: SoftPasskey,
  { name = 'Test laptop', choices = {} }: { name?: string; choices?: CeremonyChoices } = {},
): Promise<Response> {
  expect((await confirmPassword(cookie)).status).toBe(200);
  const started = await registrationOptions(cookie);
  expect(started.response.status).toBe(200);
  const answer = await device.register(started.options as PasskeyOptions, choices);
  return authPost('/api/auth/passkey/verify-registration', started.cookie, {
    response: answer,
    name,
  });
}

/**
 * Signs in with `device` and no email or password, as the sign-in page's passkey button does.
 * Returns the final answer; its cookies are the new session.
 */
export async function signInWithPasskey(
  device: SoftPasskey,
  choices: CeremonyChoices = {},
): Promise<Response> {
  const start = await authGet('/api/auth/passkey/generate-authenticate-options');
  expect(start.status).toBe(200);
  const options = (await start.json()) as PasskeyOptions;
  const answer = await device.authenticate(options, choices);
  return authPost('/api/auth/passkey/verify-authentication', cookieHeader(start), {
    response: answer,
  });
}

/** The session cookie of a sign-in answer, or an empty string. */
export function sessionCookie(response: Response): string {
  return (
    response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.includes('session_token') && !c.endsWith('=')) ?? ''
  );
}

export { PASSWORD };
