import { Stars } from '../pages/EventsPage';
import { formatDate } from '../lib/format';
import { asList, useApi } from '../lib/useApi';
import { Drawer, ErrorState, Skeleton } from './ui';

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));

/** A drawer with the average rating and the reviews for one event or one place (G1). */
export function ReviewsDrawer({ target, onClose }: { target: { title: string; query: string } | null; onClose: () => void }) {
  return (
    <Drawer open={!!target} onClose={onClose} title={target?.title ?? ''} subtitle={`GET /reviews?${target?.query ?? ''} · G1 Reviews`}>
      {target && <ReviewList query={target.query} />}
    </Drawer>
  );
}

export function ReviewList({ query }: { query: string }) {
  const { data, error, loading, reload } = useApi<unknown>(`/reviews?${query}`);
  const reviews = asList(data) ?? [];
  if (loading && data === undefined) return <Skeleton className="h-24" />;
  if (error) return <ErrorState compact error={error} owner="G1 Reviews" onRetry={reload} />;
  if (reviews.length === 0) return <p className="text-sm text-ink-500">No reviews yet.</p>;
  // A place's reviews are scored by their place rating, an event's by the event rating.
  const key = query.startsWith('venue_id=') ? 'place_rating' : 'rating';
  const rated = reviews.filter((r) => typeof r[key] === 'number');
  const avg = rated.length ? rated.reduce((n, r) => n + Number(r[key]), 0) / rated.length : 0;
  return (
    <>
      <div className="mb-4 flex items-center gap-3 rounded-xl bg-ink-50 p-4">
        <span className="text-3xl font-bold tabular-nums text-ink-900">{avg.toFixed(1)}</span>
        <div>
          <Stars value={Math.round(avg)} />
          <p className="mt-0.5 text-xs text-ink-500">{key === 'place_rating' ? 'Place rating · ' : ''}{rated.length} review{rated.length === 1 ? '' : 's'}</p>
        </div>
      </div>
      <ul className="space-y-3">
        {reviews.map((r, i) => (
          <li key={s(r.review_id ?? i)} className="rounded-xl p-3.5 ring-1 ring-ink-100">
            <div className="flex items-center justify-between gap-3">
              <Stars value={Number(r[key]) || 0} />
              <span className="truncate text-xs text-ink-400">{[s(r.author_name), r.created_at ? formatDate(s(r.created_at), { time: false }) : ''].filter(Boolean).join(' · ')}</span>
            </div>
            {key === 'rating' && typeof r.place_rating === 'number' && <p className="mt-1 flex items-center gap-1.5 text-xs text-ink-500">Place <Stars value={r.place_rating} /></p>}
            {key === 'place_rating' && typeof r.rating === 'number' && <p className="mt-1 flex items-center gap-1.5 text-xs text-ink-500">Event <Stars value={r.rating} /></p>}
            {!!(r.event_title || r.venue_name) && <p className="mt-1 text-xs font-medium text-ink-500">{[s(r.event_title), s(r.venue_name)].filter(Boolean).join(' · ')}</p>}
            {typeof r.comment === 'string' && r.comment && <p className="mt-1.5 text-sm text-ink-700">{r.comment}</p>}
          </li>
        ))}
      </ul>
    </>
  );
}

/** "4.2 · 3 reviews" when the row has a rating (and maybe a count), otherwise "Reviews". */
export const ratingLabel = (row: Row) =>
  typeof row.rating === 'number'
    ? `${row.rating.toFixed(1)}${row.review_count !== undefined ? ` · ${Number(row.review_count) || 0} review${Number(row.review_count) === 1 ? '' : 's'}` : ''}`
    : 'Reviews';
