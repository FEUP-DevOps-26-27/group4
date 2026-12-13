// Events come from G2 (openapi/event-service.yaml and promoter-service.yaml in FEUP-DevOps-26-27/Group-2).
// An event starts as a DRAFT without a place; its promoter books a place (G2 asks Places, G5) and
// publishes it. A PUBLISHED event can be postponed or cancelled, and becomes COMPLETED when it ends.
// Ticket types and prices belong to Tickets (G3), not to the event.

export const CATEGORIES = ['MUSIC', 'THEATER', 'SPORTS', 'CONFERENCE', 'OTHER'] as const;
export type Category = (typeof CATEGORIES)[number];
export const STATUSES = ['DRAFT', 'PUBLISHED', 'COMPLETED', 'CANCELLED'] as const;
export type EventStatus = (typeof STATUSES)[number];

/** An event as G2 returns it (GET /events, GET /events/{id}, GET /me/events). */
export interface G2Event {
  eventId: string;
  promoterId: string;
  title: string;
  description: string;
  category: Category;
  minAge: number | null;
  maxTickets: number;
  status: EventStatus;
  placeId: string | null;
  placeName: string | null;
  city: string | null;
  startDateTime: string;
  endDateTime: string;
}

/** One page of a G2 list. */
export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

/** A place G2 offers for a DRAFT (GET /events/{id}/places): free on the event days and big enough. */
export interface PlaceOffer {
  placeId: string;
  name: string;
  city: string;
  capacity: number;
  rating: number | null;
}

/** A promoter's profile (G2 promoter service). Only the contact email is public. */
export interface PromoterProfile {
  promoterId: string;
  taxId: string;
  contactEmail: string;
}

const CATEGORY_LABEL: Record<Category, string> = { MUSIC: 'Music', THEATER: 'Theatre', SPORTS: 'Sports', CONFERENCE: 'Conference', OTHER: 'Other' };
export const categoryLabel = (c: string) => CATEGORY_LABEL[c as Category] ?? c;
const STATUS_LABEL: Record<EventStatus, string> = { DRAFT: 'Draft', PUBLISHED: 'Published', COMPLETED: 'Ended', CANCELLED: 'Cancelled' };
export const statusLabel = (s: string) => STATUS_LABEL[s as EventStatus] ?? s;

/** "Sat 20 Jan, 21:00 – 23:30", or with both dates when it spans days. */
export function whenLabel(e: Pick<G2Event, 'startDateTime' | 'endDateTime'>) {
  const a = new Date(e.startDateTime);
  const b = new Date(e.endDateTime);
  const day = (d: Date) => d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
  const time = (d: Date) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (isNaN(a.getTime())) return '';
  if (isNaN(b.getTime())) return `${day(a)}, ${time(a)}`;
  return a.toDateString() === b.toDateString() ? `${day(a)}, ${time(a)} – ${time(b)}` : `${day(a)}, ${time(a)} – ${day(b)}, ${time(b)}`;
}
export const whereLabel = (e: Pick<G2Event, 'placeName' | 'city'>) => [e.placeName, e.city].filter(Boolean).join(' · ');

export const isCancelled = (e: Pick<G2Event, 'status'>) => e.status === 'CANCELLED';
/** Has the event ended? COMPLETED, or PUBLISHED with its end in the past (G2 completes it shortly after). */
export const hasEnded = (e: Pick<G2Event, 'status' | 'endDateTime'>) =>
  e.status === 'COMPLETED' || (e.status === 'PUBLISHED' && new Date(e.endDateTime).getTime() < Date.now());

/**
 * For rows that are not G2 events (G3 tickets): has the event taken place? Ended, or its start time has
 * passed (a cancelled event never took place).
 */
export function isConcluded(status: string | null | undefined, start: string | null | undefined) {
  if (status && /cancel/i.test(status)) return false;
  return (!!status && /ended|completed|finished|concluded|past/i.test(status)) || (!!start && new Date(start).getTime() < Date.now());
}

const POSTERS = [
  'from-[#ff6a3d] via-[#d13a0f] to-[#3b1a4a]',
  'from-[#7c5cff] via-[#4b2fc2] to-[#15161f]',
  'from-[#00b3a4] via-[#0b6e78] to-[#15161f]',
  'from-[#ffb03b] via-[#e2581c] to-[#5a1630]',
  'from-[#ff4f8b] via-[#9b2a7a] to-[#1d1638]',
  'from-[#3da5ff] via-[#2457c5] to-[#141633]',
];
export function posterFor(seed: string) {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) | 0;
  return POSTERS[Math.abs(h) % POSTERS.length];
}

/** "YYYY-MM-DDTHH:MM" in local time, as a datetime-local input wants it. */
export const toLocalInput = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
/** A datetime-local value as the ISO 8601 UTC string G2 wants. */
export const fromLocalInput = (v: string) => new Date(v).toISOString();

/** A Portuguese tax ID (NIF): 9 digits, not starting with 0, with a valid check digit (G2's rule). */
export function validNif(raw: string) {
  const d = raw.replace(/\s+/g, '');
  if (!/^[1-9]\d{8}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += Number(d[i]) * (9 - i);
  const r = sum % 11;
  return (r < 2 ? 0 : 11 - r) === Number(d[8]);
}

// ---------------- Tickets (G3): ticket types and prices ----------------
// From G3 Ticketing's openapi.json. A promoter sets an event's ticket types (name, price, quantity) once
// it is published; sales open once it has one. Prices are strings with two decimals ("25.00").

export interface TicketType {
  ticketTypeId: string;
  name: string;
  price: string;
  available: number;
}
/** GET /ticketing/events/{id}/availability */
export interface Availability {
  eventId: string;
  title: string;
  salesStatus: 'NOT_OPEN' | 'OPEN' | 'CANCELLED' | 'COMPLETED';
  startDateTime: string;
  ticketTypes: TicketType[];
  currency: 'EUR';
}
/** GET /ticketing/events/{id}/sales and PUT .../ticket-types answer this (the event's promoter only). */
export interface Sales {
  eventId: string;
  salesStatus: Availability['salesStatus'];
  maxTickets: number;
  taken: number;
  ticketTypes: (TicketType & { quantity: number; sold: number; returned: number; held: number })[];
}
/** POST /reservations answers this: the tickets are held while the attendee pays. */
export interface Reservation {
  reservationId: string;
  eventId: string;
  status: 'HELD' | 'CONFIRMED' | 'EXPIRED' | 'CANCELLED';
  expiresAt: string;
  items: { ticketTypeId: string; quantity: number; unitPrice: string }[];
  total: string;
  currency: 'EUR';
  ticketIds: string[];
}
