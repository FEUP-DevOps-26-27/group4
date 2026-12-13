import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Pencil, Star, Trash2 } from 'lucide-react';
import { ApiError, api, describeError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDate, shortId } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Button, Drawer, ErrorState, Skeleton, cx } from './ui';

// Reviews and ratings come from G1 (openapi.json in FEUP-DevOps-26-27/Group-1), behind our Gateway at
// /reviews and /ratings. A review rates one thing: an ended event (target EVENT) or the venue it took
// place in (target VENUE). Reading needs no token; writing needs one, and G1 checks with G3 that the
// author had a ticket. Authors edit or delete their own reviews; admins can delete any.

export type Target = 'EVENT' | 'VENUE';
export interface Review {
  reviewId: string;
  eventId: string;
  target: Target;
  /** Set when target is VENUE. */
  venueId: string | null;
  userId: string;
  rating: number;
  content: string | null;
  createdAt: string;
  updatedAt: string | null;
}
export interface Rating {
  /** One decimal place; null when count is 0. */
  average: number | null;
  count: number;
  /** Reviews per star, keys "1" to "5". */
  distribution: Record<string, number>;
}

/** What a list of reviews is about: one event, one venue, one author, or everything. */
export type ReviewScope = { event: string } | { venue: string } | { user: string } | 'all';

export function reviewsPath(scope: ReviewScope) {
  if (scope === 'all') return '/reviews';
  if ('event' in scope) return `/reviews?eventId=${encodeURIComponent(scope.event)}&target=EVENT`;
  if ('venue' in scope) return `/reviews?venueId=${encodeURIComponent(scope.venue)}&target=VENUE`;
  return `/reviews?userId=${encodeURIComponent(scope.user)}`;
}
function ratingPath(scope: ReviewScope) {
  if (scope !== 'all' && 'event' in scope) return `/ratings/events/${encodeURIComponent(scope.event)}`;
  if (scope !== 'all' && 'venue' in scope) return `/ratings/venues/${encodeURIComponent(scope.venue)}`;
  return null;
}

/** G1's error codes, said for people. Falls back to the usual messages. */
export function reviewError(e: unknown): { title: string; detail: string } {
  const code = e instanceof ApiError && e.body && typeof e.body === 'object' ? (e.body as { code?: unknown }).code : undefined;
  switch (code) {
    case 'NOT_ATTENDEE': return { title: 'Only attendees can review', detail: 'You need a ticket for this event to review it or its venue.' };
    case 'ALREADY_REVIEWED': return { title: 'Already reviewed', detail: 'You can edit or delete your review instead.' };
    case 'EVENT_NOT_ENDED': return { title: 'Not over yet', detail: 'You can review an event once it has ended.' };
    case 'EVENT_CANCELLED': return { title: 'Event cancelled', detail: 'Cancelled events can’t be reviewed.' };
    case 'NOT_AUTHOR': return { title: 'Not your review', detail: 'Only its author can change it.' };
    case 'TICKETS_UNAVAILABLE': return { title: 'Can’t check your ticket', detail: 'The ticketing service (G3) didn’t answer. Try again later.' };
    case 'AUTH_UNAVAILABLE': return { title: 'Can’t check your sign-in', detail: 'The reviews service couldn’t check your token. Try again later.' };
    default: return describeError(e, 'G1 Reviews');
  }
}

// ---------------- Stars ----------------
export function Stars({ value }: { value: number }) {
  return (
    <span className="flex" aria-label={`${value} out of 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} className={cx('size-4', value >= n ? 'fill-amber-400 text-amber-400' : 'text-ink-300')} />
      ))}
    </span>
  );
}

/** Pick 1 to 5 stars. */
function StarPicker({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => void }) {
  const [hover, setHover] = useState(0);
  return (
    <div className="flex items-center gap-3">
      <span className="w-20 text-sm text-ink-600">{label}</span>
      <div className="flex gap-1" onMouseLeave={() => setHover(0)} role="radiogroup" aria-label={`${label} rating`}>
        {[1, 2, 3, 4, 5].map((n) => (
          <button key={n} type="button" role="radio" aria-checked={value === n} aria-label={`${label}: ${n} star${n > 1 ? 's' : ''}`} onMouseEnter={() => setHover(n)} onClick={() => onChange(n)} className="p-0.5">
            <Star className={cx('size-6 transition-colors', (hover || value) >= n ? 'fill-amber-400 text-amber-400' : 'text-ink-300')} />
          </button>
        ))}
      </div>
    </div>
  );
}

const textareaCls = 'block w-full rounded-lg px-3 py-2 text-sm ring-1 ring-inset ring-ink-200 placeholder:text-ink-400 focus:outline-none focus:ring-2 focus:ring-brand-500';

// ---------------- Rating summary ----------------
/** Average, count and the reviews per star, from GET /ratings/events/{id} or /ratings/venues/{id}. */
function RatingSummary({ rating, label }: { rating: Rating; label?: string }) {
  const max = Math.max(1, ...Object.values(rating.distribution ?? {}));
  return (
    <div className="mb-4 flex items-center gap-5 rounded-xl bg-ink-50 p-4">
      <div>
        <span className="text-3xl font-bold tabular-nums text-ink-900">{rating.average?.toFixed(1) ?? '–'}</span>
        <Stars value={Math.round(rating.average ?? 0)} />
        <p className="mt-0.5 text-xs text-ink-500">{label ? `${label} · ` : ''}{rating.count} review{rating.count === 1 ? '' : 's'}</p>
      </div>
      <ul className="flex-1 space-y-0.5" aria-label="Reviews per star">
        {[5, 4, 3, 2, 1].map((n) => {
          const c = rating.distribution?.[String(n)] ?? 0;
          return (
            <li key={n} className="flex items-center gap-2 text-xs text-ink-500">
              <span className="w-3 tabular-nums">{n}</span>
              <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink-200">
                <span className="block h-full rounded-full bg-amber-400" style={{ width: `${(c / max) * 100}%` }} />
              </span>
              <span className="w-6 text-right tabular-nums">{c}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------- One review ----------------
function ReviewItem({ r, showSubject, onChanged }: { r: Review; showSubject: boolean; onChanged: () => void }) {
  const { claims, hasRole } = useAuth();
  const toast = useToast();
  const mine = !!claims?.sub && claims.sub === r.userId;
  const canDelete = mine || hasRole('admin');
  const [editing, setEditing] = useState(false);
  const [rating, setRating] = useState(r.rating);
  const [content, setContent] = useState(r.content ?? '');
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);

  async function save() {
    setBusy('save');
    try {
      // PATCH takes only rating and content; an empty comment removes it (null).
      await api('PATCH', `/reviews/${encodeURIComponent(r.reviewId)}`, { body: { rating, content: content.trim() || null } });
      toast({ tone: 'success', title: 'Review updated' });
      setEditing(false);
      onChanged();
    } catch (e) {
      toast({ tone: 'error', ...reviewError(e) });
    } finally {
      setBusy(null);
    }
  }
  async function remove() {
    if (!confirm(mine ? 'Delete your review?' : 'Delete this review? It will be removed for everyone.')) return;
    setBusy('delete');
    try {
      await api('DELETE', `/reviews/${encodeURIComponent(r.reviewId)}`);
      toast({ tone: 'success', title: 'Review deleted' });
      onChanged();
    } catch (e) {
      toast({ tone: 'error', ...reviewError(e) });
      setBusy(null);
    }
  }

  return (
    <li className="rounded-xl p-3.5 ring-1 ring-ink-100">
      {editing ? (
        <div className="space-y-2">
          <StarPicker label={r.target === 'VENUE' ? 'The venue' : 'The event'} value={rating} onChange={setRating} />
          <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={3} maxLength={2000} placeholder="Comment (optional)" aria-label="Comment" className={textareaCls} />
          <div className="flex gap-2">
            <Button size="sm" onClick={save} loading={busy === 'save'}>Save</Button>
            <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setRating(r.rating); setContent(r.content ?? ''); }}>Cancel</Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3">
            <Stars value={r.rating} />
            <span className="truncate text-xs text-ink-400">
              {[mine ? 'You' : '', formatDate(r.createdAt, { time: false }), r.updatedAt ? 'edited' : ''].filter(Boolean).join(' · ')}
            </span>
          </div>
          {showSubject && (
            <p className="mt-1 text-xs font-medium text-ink-500">
              {r.target === 'VENUE' ? 'Venue of event ' : 'Event '}
              <Link to={`/events?event=${encodeURIComponent(r.eventId)}`} className="font-mono text-brand-700 hover:underline">{shortId(r.eventId)}</Link>
            </p>
          )}
          {r.content && <p className="mt-1.5 whitespace-pre-line text-sm text-ink-700">{r.content}</p>}
          {(mine || canDelete) && (
            <div className="mt-2 flex gap-1">
              {mine && <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" />} onClick={() => setEditing(true)}>Edit</Button>}
              {canDelete && <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} loading={busy === 'delete'} onClick={remove}>Delete</Button>}
            </div>
          )}
        </>
      )}
    </li>
  );
}

// ---------------- Lists ----------------
/**
 * The reviews for one event, one venue, one author or everyone, newest first (GET /reviews), with the
 * event's or venue's rating above them (GET /ratings/...). `version` reloads them from outside.
 */
export function ReviewList({ scope, version = 0, empty = 'No reviews yet.' }: { scope: ReviewScope; version?: number; empty?: string }) {
  const list = useApi<Review[]>(reviewsPath(scope));
  const rPath = ratingPath(scope);
  const rating = useApi<Rating>(rPath);
  const reloadList = list.reload;
  const reloadRating = rating.reload;
  useEffect(() => {
    if (version) { reloadList(); reloadRating(); }
  }, [version, reloadList, reloadRating]);
  const reload = () => { list.reload(); if (rPath) rating.reload(); };

  if (list.loading && list.data === undefined) return <Skeleton className="h-24" />;
  if (list.error) return <ErrorState compact error={list.error} owner="G1 Reviews" onRetry={reload} />;
  const reviews = Array.isArray(list.data) ? list.data : [];
  const isVenue = scope !== 'all' && 'venue' in scope;
  return (
    <>
      {rating.data && rating.data.count > 0 && <RatingSummary rating={rating.data} label={isVenue ? 'Venue rating' : undefined} />}
      {reviews.length === 0 ? (
        <p className="text-sm text-ink-500">{empty}</p>
      ) : (
        <ul className="space-y-3">
          {reviews.map((r) => <ReviewItem key={r.reviewId} r={r} showSubject={scope === 'all' || 'user' in scope} onChanged={reload} />)}
        </ul>
      )}
    </>
  );
}

export type ReviewsTarget = { title: string; scope: ReviewScope };

/** A drawer with the rating and the reviews of one event or one venue. */
export function ReviewsDrawer({ target, onClose }: { target: ReviewsTarget | null; onClose: () => void }) {
  return (
    <Drawer open={!!target} onClose={onClose} title={target?.title ?? ''} subtitle={target ? `GET ${reviewsPath(target.scope)} · G1 Reviews` : ''}>
      {target && <ReviewList scope={target.scope} />}
    </Drawer>
  );
}

// ---------------- Writing ----------------
/**
 * Review an ended event and, separately, the venue it took place in: G1 keeps them as two reviews
 * (POST /reviews { eventId, target, rating, content }), one per person and target. What the person has
 * already reviewed is left out; they edit those from the list.
 */
export function ReviewForm({ eventId, hasVenue, onDone }: { eventId: string; hasVenue: boolean; onDone?: () => void }) {
  const toast = useToast();
  const { claims } = useAuth();
  const mineQuery = claims?.sub ? `/reviews?eventId=${encodeURIComponent(eventId)}&userId=${encodeURIComponent(claims.sub)}` : null;
  const mine = useApi<Review[]>(mineQuery);
  const done = new Set((Array.isArray(mine.data) ? mine.data : []).map((r) => r.target));
  const askEvent = !done.has('EVENT');
  const askVenue = hasVenue && !done.has('VENUE');
  const [rating, setRating] = useState(0);
  const [venueRating, setVenueRating] = useState(0);
  const [content, setContent] = useState('');
  const [venueContent, setVenueContent] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit() {
    const posts: Array<{ target: Target; rating: number; content: string }> = [];
    if (askEvent && rating) posts.push({ target: 'EVENT', rating, content });
    if (askVenue && venueRating) posts.push({ target: 'VENUE', rating: venueRating, content: venueContent });
    if (!posts.length) return;
    setBusy(true);
    let posted = 0;
    for (const p of posts) {
      try {
        await api('POST', '/reviews', { body: { eventId, target: p.target, rating: p.rating, content: p.content.trim() || null } });
        posted++;
      } catch (e) {
        const { title, detail } = reviewError(e);
        toast({ tone: 'error', title: `${p.target === 'VENUE' ? 'Venue' : 'Event'} review: ${title}`, detail });
        // The same reason (not an attendee, not ended...) applies to the other target too.
        if (e instanceof ApiError && e.status !== 409) break;
      }
    }
    setBusy(false);
    if (posted) {
      toast({ tone: 'success', title: 'Thanks for your review' });
      setRating(0); setVenueRating(0); setContent(''); setVenueContent('');
      mine.reload();
      onDone?.();
    }
  }

  if (!mineQuery) return null;
  if (mine.loading && mine.data === undefined) return <Skeleton className="h-16" />;
  if (!askEvent && !askVenue) {
    return <p className="text-sm text-ink-500">You’ve reviewed this event{hasVenue ? ' and its venue' : ''}. You can edit or delete your review{hasVenue ? 's' : ''} in the list.</p>;
  }
  return (
    <div className="space-y-3">
      {askEvent && (
        <div className="space-y-2">
          <StarPicker label="The event" value={rating} onChange={setRating} />
          {rating > 0 && <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={2} maxLength={2000} placeholder="About the event (optional)" aria-label="Comment on the event" className={cx(textareaCls, 'fade-in')} />}
        </div>
      )}
      {askVenue && (
        <div className="space-y-2">
          <StarPicker label="The venue" value={venueRating} onChange={setVenueRating} />
          {venueRating > 0 && <textarea value={venueContent} onChange={(e) => setVenueContent(e.target.value)} rows={2} maxLength={2000} placeholder="About the venue (optional)" aria-label="Comment on the venue" className={cx(textareaCls, 'fade-in')} />}
        </div>
      )}
      {(rating > 0 || venueRating > 0) && <Button size="sm" onClick={submit} loading={busy}>Post review</Button>}
    </div>
  );
}

/** "4.2 · 3 reviews" when the row has a rating (and maybe a count), otherwise "Reviews". */
export const ratingLabel = (row: Record<string, unknown>) =>
  typeof row.rating === 'number'
    ? `${row.rating.toFixed(1)}${row.review_count !== undefined ? ` · ${Number(row.review_count) || 0} review${Number(row.review_count) === 1 ? '' : 's'}` : ''}`
    : 'Reviews';
