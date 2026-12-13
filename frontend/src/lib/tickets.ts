// Tickets and billing come from G3 (services/apps/ticketing/openapi.json and services/apps/billing/openapi.json
// in FEUP-DevOps-26-27/group3). Buying: POST /reservations holds the tickets for 10 minutes, POST /payments
// pays for the reservation, and the tickets exist once GET /reservations/{id} says CONFIRMED. A ticket can be
// returned up to 48 hours before the event; the refund arrives as a credit note. Money is a string ("25.00").

import { api } from './api';
import type { Reservation } from './events';

export interface G3Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export type TicketStatus = 'VALID' | 'RETURNED' | 'CANCELLED' | 'EXPIRED';
/** GET /tickets/me and GET /tickets/{id}. EXPIRED: the event has ended (the ticket was used or not). */
export interface G3Ticket {
  ticketId: string;
  reservationId: string;
  status: TicketStatus;
  event: { eventId: string; title: string; startDateTime: string; endDateTime: string };
  venue: { placeId: string; name: string | null; address: string | null; city: string | null };
  ticketType: { ticketTypeId: string; name: string };
  price: string;
  currency: 'EUR';
}

export interface BillingDetails {
  name: string;
  taxNumber?: string;
  address: string;
}
export interface Payment {
  paymentId: string;
  purpose: 'TICKETS' | 'VENUE_RENTAL';
  reservationId: string | null;
  chargeId: string | null;
  status: 'AUTHORISED' | 'CAPTURED' | 'RELEASED' | 'FAILED';
  amount: string;
  amountRefunded: string;
  currency: 'EUR';
  invoiceId: string | null;
  createdAt: string;
}
/** GET /invoices/me: invoices and credit notes (refunds). The PDF: GET /invoices/{id} with Accept: application/pdf. */
export interface Invoice {
  invoiceId: string;
  number: string;
  type: 'INVOICE' | 'CREDIT_NOTE';
  purpose: 'TICKETS' | 'VENUE_RENTAL';
  relatesTo: string | null;
  paymentId: string | null;
  refundId: string | null;
  billingDetails: BillingDetails;
  total: string;
  currency: 'EUR';
  issuedAt: string;
}
/** GET /venue-charges: what a promoter owes for a booked place. "credit" comes from an earlier paid charge it replaces. */
export interface VenueCharge {
  chargeId: string;
  bookingId: string;
  eventId: string;
  lastDay: string;
  amount: string;
  credit: string;
  amountDue: string;
  status: 'PENDING' | 'PAID' | 'CANCELLED' | 'EXPIRED' | 'REPLACED';
  replacesChargeId: string | null;
  createdAt: string;
}

export const RETURN_WINDOW_HOURS = 48;
/** G3 takes returns of VALID tickets up to 48 hours before the event starts. */
export const canReturn = (t: G3Ticket, now = Date.now()) =>
  t.status === 'VALID' && new Date(t.event.startDateTime).getTime() - now > RETURN_WINDOW_HOURS * 3600e3;
/** The event has ended: G3 marks its VALID tickets EXPIRED when it hears EventCompleted. */
export const ticketEnded = (t: G3Ticket, now = Date.now()) =>
  t.status === 'EXPIRED' || new Date(t.event.endDateTime).getTime() < now;
export const money = (amount: string | number) => Number(amount);

/**
 * G3 uses a test payment provider: there is no card form, the token stands for a card. A token starting
 * with "tok_decline" is declined, to show what a refused card looks like.
 */
export const paymentToken = (decline = false) => (decline ? 'tok_decline_demo' : `tok_demo_${crypto.randomUUID()}`);

/** Polls GET /reservations/{id} until it is no longer HELD (G3 issues the tickets after the payment). */
export async function waitForReservation(reservationId: string, tries = 20, everyMs = 1000): Promise<Reservation> {
  let last: Reservation | null = null;
  for (let i = 0; i < tries; i++) {
    last = await api<Reservation>('GET', `/reservations/${encodeURIComponent(reservationId)}`);
    if (last.status !== 'HELD') return last;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return last!;
}

const BILLING_KEY = 'dcn-billing-details';
/** The billing details last used on this browser, to prefill the next checkout. */
export function rememberedBilling(): BillingDetails | null {
  try {
    const v = JSON.parse(localStorage.getItem(BILLING_KEY) ?? 'null');
    return v && typeof v.name === 'string' ? v : null;
  } catch {
    return null;
  }
}
export const rememberBilling = (b: BillingDetails) => localStorage.setItem(BILLING_KEY, JSON.stringify(b));
