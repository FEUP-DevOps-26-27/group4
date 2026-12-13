/** G2's event schema isn't in this repo, so read the common field-name variants. */
export interface EventView {
  id: string | null;
  title: string;
  description: string;
  start: string | null;
  venueName: string | null;
  city: string | null;
  price: number | null;
  currency: string;
  category: string | null;
  status: string | null;
  ticketsLeft: number | null;
  capacity: number | null;
  /** Ticket prices by seating section (theatres have several). Empty when the event has one price. */
  prices: TicketPrice[];
  raw: Record<string, unknown>;
}
export interface TicketPrice { section: string; price: number; left: number | null }

const pick = (o: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
};
const num = (v: unknown) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? null : Number(v));
const str = (v: unknown) => (v === undefined || v === null ? null : typeof v === 'object' ? null : String(v));

export function normalizeEvent(raw: Record<string, unknown>): EventView {
  const venue = pick(raw, ['venue', 'location', 'venue_name', 'venueName', 'place']);
  const venueObj = venue && typeof venue === 'object' ? (venue as Record<string, unknown>) : null;
  const priceList = pick(raw, ['ticket_prices', 'ticketPrices', 'prices', 'price_levels']);
  const prices: TicketPrice[] = Array.isArray(priceList)
    ? priceList
        .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
        .map((p) => ({ section: str(pick(p, ['section', 'name', 'zone', 'level'])) ?? 'General admission', price: num(pick(p, ['price', 'amount'])) ?? 0, left: num(pick(p, ['left', 'available', 'tickets_left'])) }))
    : [];
  return {
    id: str(pick(raw, ['event_id', 'eventId', 'id', 'uuid'])),
    title: str(pick(raw, ['title', 'name', 'event_name', 'eventName'])) ?? 'Untitled event',
    description: str(pick(raw, ['description', 'summary', 'details'])) ?? '',
    start: str(pick(raw, ['starts_at', 'start_time', 'startTime', 'start_date', 'startDate', 'date', 'datetime', 'start'])),
    venueName: venueObj ? str(pick(venueObj, ['name', 'title'])) : str(venue),
    city: str(pick(raw, ['city'])) ?? (venueObj ? str(pick(venueObj, ['city', 'location'])) : null),
    price: num(pick(raw, ['price_from', 'priceFrom', 'min_price', 'price', 'ticket_price', 'ticketPrice'])),
    currency: str(pick(raw, ['currency'])) ?? 'EUR',
    category: str(pick(raw, ['category', 'genre', 'type'])),
    status: str(pick(raw, ['status', 'state'])),
    ticketsLeft: num(pick(raw, ['tickets_left', 'ticketsLeft', 'available', 'available_tickets', 'remaining'])),
    capacity: num(pick(raw, ['capacity', 'total_tickets', 'totalTickets'])),
    prices,
    raw,
  };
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

export function isSoldOut(e: EventView) {
  return e.status === 'sold_out' || e.ticketsLeft === 0;
}
export function isCancelled(e: EventView) {
  return !!e.status && /cancel/i.test(e.status);
}
/** Has the event taken place? Ended, or its start time has passed (a cancelled event never took place). */
export function isConcluded(status: string | null | undefined, start: string | null | undefined) {
  if (status && /cancel/i.test(status)) return false;
  return (!!status && /ended|finished|concluded|past/i.test(status)) || (!!start && new Date(start).getTime() < Date.now());
}
