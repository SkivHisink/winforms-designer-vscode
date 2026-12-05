/** Prefix of the .NET Framework engine's error when its designer thread waits on a window a component opened on the
 * engine's hidden desktop (a vendor's trial or licence notice, a message box). Kept in step with
 * StaDispatcher.BlockedByWindowPrefix in engine-net48. */
export const VENDOR_WINDOW_BLOCKED = 'VENDOR_WINDOW_BLOCKED: ';

/** The window title(s) such an error names, cleaned for display, or null when the error is something else. */
export function vendorWindowBlocking(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const at = message.indexOf(VENDOR_WINDOW_BLOCKED);
  if (at < 0) return null;
  const title = message.slice(at + VENDOR_WINDOW_BLOCKED.length).split(/\r?\n/)[0]
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
  // The engine always names a window; an empty name must still restart the blocked engine.
  return title || '?';
}
