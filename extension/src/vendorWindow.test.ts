import { describe, expect, it } from 'vitest';
import { VENDOR_WINDOW_BLOCKED, vendorWindowBlocking } from './vendorWindow';

describe('vendorWindowBlocking', () => {
  it('names the window the engine reports, wherever the transport put the prefix', () => {
    expect(vendorWindowBlocking(new Error(`${VENDOR_WINDOW_BLOCKED}About DevExpress`))).toBe('About DevExpress');
    expect(vendorWindowBlocking(new Error(`InvalidOperationException: ${VENDOR_WINDOW_BLOCKED}Trial, Notice\n   at Stack.Frame()`)))
      .toBe('Trial, Notice');
  });

  it('cleans control characters and bounds the length of a title a component chose', () => {
    expect(vendorWindowBlocking(`${VENDOR_WINDOW_BLOCKED}A\u0007B\tC`)).toBe('A B C');
    expect(vendorWindowBlocking(`${VENDOR_WINDOW_BLOCKED}${'x'.repeat(500)}`)).toHaveLength(200);
  });

  it('still recognizes a blocked engine whose window has no name', () => {
    expect(vendorWindowBlocking(new Error(VENDOR_WINDOW_BLOCKED))).toBe('?');
    expect(vendorWindowBlocking(`${VENDOR_WINDOW_BLOCKED}   `)).toBe('?');
  });

  it('is null for any other failure', () => {
    expect(vendorWindowBlocking(new Error('engine render timed out — it may be stuck (first-run)'))).toBeNull();
    expect(vendorWindowBlocking(undefined)).toBeNull();
  });
});
