import {request} from './api.ts';
import {guestPaths, type GuestTab} from './preview.ts';

/**
 * Whether a public list has something to show. Empty, slow and unavailable all mean no: the first
 * page then keeps to the sample in the demo and never leads a visitor into an empty list.
 */
export async function hasOffers(tab: GuestTab): Promise<boolean> {
  try {
    const page = await request<{items?: unknown}>(`${guestPaths[tab]}?limit=1`);
    return Array.isArray(page?.items) && page.items.length > 0;
  } catch { return false; }
}
