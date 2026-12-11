import type {Stock} from '../types';
/** Available stock (quantity less reserved) at or below the manager's level, matching the server's alert rule. */
export function isLowStock(item: Pick<Stock, 'quantity' | 'reserved_quantity' | 'reorder_level'>): boolean {
  if (item.reorder_level === null || item.reorder_level === undefined || item.reorder_level === '') return false;
  return Number(item.quantity) - Number(item.reserved_quantity ?? 0) <= Number(item.reorder_level);
}
