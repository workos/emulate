import { totpCode, TOTP_STEP_SECONDS, TOTP_WINDOW_STEPS } from './helpers.js';

/**
 * A six-digit code the factor's secret does not produce in the accepted window (one step either
 * side of now, plus one more for a step boundary crossed mid-test), and none of `exclude` — the
 * code a test stored on the challenge, say. A fixed guess like `000000` is a real code once in a
 * million steps, which is once too often for a test.
 */
export function wrongTotpCode(secret: string, exclude: string[] = [], at = Date.now()): string {
  const accepted = new Set(exclude);
  for (let drift = -TOTP_WINDOW_STEPS - 1; drift <= TOTP_WINDOW_STEPS + 1; drift++) {
    accepted.add(totpCode(secret, at + drift * TOTP_STEP_SECONDS * 1000));
  }
  for (let n = 0; n < 1_000_000; n++) {
    const code = String(n).padStart(6, '0');
    if (!accepted.has(code)) return code;
  }
  throw new Error('every six-digit code is accepted');
}
