// Cross-runtime Web Crypto utilities for Remote pairing and PIN verification.
import { PIN_LENGTH } from './types.js';

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Generate a cryptographically random hex token. */
export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

/** Validate a 6-digit numeric PIN. */
export function isValidPin(pin: string): boolean {
  return new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin);
}

/** Constant-time string comparison to avoid timing leaks on tokens and hashes. */
export function timingSafeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  const max = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < max; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

/** Compute a SHA-256 hex digest for opaque high-entropy tokens (never used directly for PINs). */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return toHex(new Uint8Array(digest));
}

/** Hash a 6-digit PIN with PBKDF2-HMAC-SHA256 and a random hex salt. */
export async function hashPin(pin: string, saltHex: string, iterations = 100_000): Promise<string> {
  const saltBytes = fromHex(saltHex);
  if (!saltBytes || saltBytes.length < 16) {
    throw new Error('Salt PIN tidak valid.');
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(pin),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const salt = new Uint8Array(saltBytes.length);
  salt.set(saltBytes);
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial,
    256,
  );
  return toHex(new Uint8Array(derived));
}

/** Verify a PIN against a stored salt and PBKDF2 hash in constant time. */
export async function verifyPinHash(pin: string, saltHex: string, expectedHash: string): Promise<boolean> {
  if (!isValidPin(pin) || !expectedHash) return false;
  try {
    const computed = await hashPin(pin, saltHex);
    return timingSafeEqual(computed, expectedHash);
  } catch {
    return false;
  }
}
