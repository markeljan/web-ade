import { createHmac } from 'node:crypto';

let cachedSecret: Uint8Array | null | undefined;

/**
 * Resolves the HMAC key used by AI SDK 7 `experimental_toolApprovalSecret` to sign Sentinel
 * tool-approval requests, so a client that controls message history cannot forge an approval.
 *
 * Precedence:
 * 1. `TOOL_APPROVAL_SECRET` (explicit, recommended to rotate independently).
 * 2. A purpose-bound key derived from `BETTER_AUTH_SECRET` / `AUTH_SECRET` (already required in
 *    production), so signing is on by default with zero extra configuration.
 * 3. Unset (local dev without auth secrets): approvals stay unsigned, matching prior behavior.
 *
 * The secret never leaves the server; only signatures are streamed to the client.
 */
export function getToolApprovalSecret(): Uint8Array | undefined {
  if (cachedSecret !== undefined) return cachedSecret ?? undefined;

  const explicit = process.env.TOOL_APPROVAL_SECRET?.trim();
  if (explicit) {
    cachedSecret = new TextEncoder().encode(explicit);
    return cachedSecret;
  }

  const authSecret = process.env.BETTER_AUTH_SECRET?.trim() || process.env.AUTH_SECRET?.trim();
  if (authSecret) {
    cachedSecret = new Uint8Array(
      createHmac('sha256', authSecret).update('web-ade:tool-approval-signing:v1').digest(),
    );
    return cachedSecret;
  }

  cachedSecret = null;
  return undefined;
}

/** Spread into `streamText` / `ToolLoopAgent` options. Empty when no secret is configured. */
export function toolApprovalSecretOption(): { experimental_toolApprovalSecret?: Uint8Array } {
  const secret = getToolApprovalSecret();
  return secret ? { experimental_toolApprovalSecret: secret } : {};
}
