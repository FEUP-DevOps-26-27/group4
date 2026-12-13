import { useState, type FormEvent } from 'react';
import { CreditCard } from 'lucide-react';
import { ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatMoney } from '../lib/format';
import { paymentToken, rememberBilling, rememberedBilling, type BillingDetails } from '../lib/tickets';
import { Button, ErrorState, Field } from './ui';

export interface PayRequest {
  body: { paymentToken: string; billingDetails: BillingDetails };
  idempotencyKey: string;
}

/**
 * Billing details and the payment button, for G3 Billing's payments (tickets and venue charges).
 * G3 runs a test payment provider, so there is no card form; "Simulate a declined card" sends a token
 * G3 declines. Each payment carries an Idempotency-Key; it is kept for a retry after a network error, so
 * the same payment is never made twice.
 */
export function Checkout({ amount, onPay, label = 'Pay', owner = 'G3 Billing' }: {
  amount: string | number;
  onPay: (req: PayRequest) => Promise<void>;
  label?: string;
  owner?: string;
}) {
  const { user } = useAuth();
  const saved = rememberedBilling();
  const [name, setName] = useState(saved?.name ?? user?.name ?? '');
  const [taxNumber, setTaxNumber] = useState(saved?.taxNumber ?? '');
  const [address, setAddress] = useState(saved?.address ?? '');
  const [decline, setDecline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [key, setKey] = useState(() => crypto.randomUUID());

  async function submit(e: FormEvent) {
    e.preventDefault();
    const billingDetails: BillingDetails = { name: name.trim(), address: address.trim(), ...(taxNumber.trim() && { taxNumber: taxNumber.trim() }) };
    setBusy(true);
    setErr(null);
    try {
      await onPay({ body: { paymentToken: paymentToken(decline), billingDetails }, idempotencyKey: key });
      rememberBilling(billingDetails);
    } catch (error) {
      setErr(error);
      // A definite answer (declined, conflict...) ends this attempt; a lost connection may be retried as is.
      const retryable = error instanceof ApiError && (error.status === 0 || error.status >= 500);
      if (!retryable) setKey(crypto.randomUUID());
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <Field label="Name on the invoice" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} required />
      <Field label="Billing address" value={address} onChange={(e) => setAddress(e.target.value)} maxLength={500} required />
      <Field label="Tax number (NIF), optional" value={taxNumber} onChange={(e) => setTaxNumber(e.target.value)} maxLength={50} />
      <label className="flex items-center gap-2 text-sm text-ink-600">
        <input type="checkbox" checked={decline} onChange={(e) => setDecline(e.target.checked)} className="size-4 accent-brand-600" />
        Simulate a declined card (G3 uses a test payment provider)
      </label>
      {err ? <ErrorState compact error={err} owner={owner} /> : null}
      <Button type="submit" loading={busy} icon={<CreditCard className="size-4" />}>{label} {formatMoney(Number(amount))}</Button>
    </form>
  );
}
