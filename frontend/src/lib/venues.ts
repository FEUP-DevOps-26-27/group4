/**
 * G5 Places' venue format, from G5's openapi.yaml (FEUP-DevOps-26-27/feup.devops.places). A venue belongs to the
 * venue manager who submitted it (venueManagerId). Amounts are EUR strings with two decimals ("800.00"),
 * days are "YYYY-MM-DD".
 */
export const VENUE_TYPES = ['open-air', 'stadium', 'pavilion', 'auditorium', 'conference centre', 'other'] as const;

export interface Room { name: string; capacity: number; area: number; layoutImage: string }
export interface Equipment { item: string; quantity: number }
export interface VenueDetails {
  name: string;
  address: { street: string; postalCode: string; city: string };
  coordinates: { latitude: number; longitude: number };
  capacity: number;
  area: number;
  pricePerDay: string;
  type: string;
  images: string[];
  equipment: Equipment[];
  rooms: Room[];
}
export interface Venue extends VenueDetails {
  id: string;
  venueManagerId: string;
  listed: boolean;
  roomCount: number;
  rating?: number;
}
export interface Booking { id: string; eventId: string; promoterId: string; venueId: string; firstDay: string; lastDay: string; amount: string }

export const cityOf = (v: Partial<Venue>) => v.address?.city ?? '';
export const typeLabel = (t: string) => (t ? t[0].toUpperCase() + t.slice(1) : '');
/** "800.00" → 800 (or null when missing). */
export const amount = (a: unknown) => (a === undefined || a === null || a === '' || isNaN(Number(a)) ? null : Number(a));
/** 800 → "800.00", as G5 wants amounts. */
export const toAmount = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/** The local calendar day of a date, as "YYYY-MM-DD". */
export const dayOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + n);
  return dayOf(d);
};
/** Every day from first to last, both included. */
export const daysBetween = (first: string, last: string) => {
  const out: string[] = [];
  for (let d = first; d <= last && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
};
/**
 * The first days on which a stay of `length` consecutive days fits in the window [from, to] without
 * touching a taken day (from G5's GET /venues/{id}/availability) and without starting before `earliest`.
 */
export function freeStarts(from: string, to: string, length: number, taken: string[], earliest: string) {
  const busy = new Set(taken);
  return daysBetween(from, to).filter((d) => {
    if (d < earliest || addDays(d, length - 1) > to) return false;
    for (let i = 0; i < length; i++) if (busy.has(addDays(d, i))) return false;
    return true;
  });
}

/** The ids of the venues this person submitted, kept in the browser: G5's search returns Listed venues
 * only, so an Unlisted one can only be found again by its id (GET /venues/{id}). */
const mineKey = (userId: string) => `dcn-my-venues:${userId}`;
export const rememberedVenues = (userId: string): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(mineKey(userId)) ?? '[]');
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
};
export const rememberVenue = (userId: string, id: string, keep = true) => {
  const set = new Set(rememberedVenues(userId));
  if (keep) set.add(id);
  else set.delete(id);
  localStorage.setItem(mineKey(userId), JSON.stringify([...set]));
};
