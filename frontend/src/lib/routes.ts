/** Mirror of the gateway routes defined in dcn_architecture/lib/dcn-stack.ts. */
export interface GatewayDomain {
  prefix: string;
  owner: string;
  service: string;
  access: 'public' | 'jwt' | 'service-key';
  note?: string;
}

export const GATEWAY_DOMAINS: GatewayDomain[] = [
  { prefix: '/users/register', owner: 'G4', service: 'Users', access: 'public', note: 'POST' },
  { prefix: '/users/login', owner: 'G4', service: 'Users', access: 'public', note: 'POST' },
  { prefix: '/users', owner: 'G4', service: 'Users', access: 'service-key', note: 'GET ?email=' },
  { prefix: '/users/{id}', owner: 'G4', service: 'Users', access: 'jwt' },
  { prefix: '/.well-known/openid-configuration', owner: 'G4', service: 'Users', access: 'public' },
  { prefix: '/.well-known/jwks.json', owner: 'G4', service: 'Users', access: 'public' },
  { prefix: '/admin', owner: 'G4', service: 'Users', access: 'jwt', note: 'Admins only (GET, PATCH)' },
  { prefix: '/events', owner: 'G2', service: 'Events', access: 'public', note: 'Every GET is public at the Gateway (G2 checks the token on owner-only ones); writes need a JWT' },
  { prefix: '/promoters', owner: 'G2', service: 'Events', access: 'jwt' },
  { prefix: '/me', owner: 'G2', service: 'Events', access: 'jwt' },
  { prefix: '/reviews', owner: 'G1', service: 'Reviews', access: 'public', note: 'GET is public; writes need a JWT' },
  { prefix: '/ratings', owner: 'G1', service: 'Reviews', access: 'public', note: 'GET only' },
  { prefix: '/venues', owner: 'G5', service: 'Venues', access: 'jwt' },
  { prefix: '/reservations', owner: 'G3', service: 'Ticketing', access: 'jwt' },
  { prefix: '/tickets', owner: 'G3', service: 'Ticketing', access: 'jwt' },
  { prefix: '/ticketing', owner: 'G3', service: 'Ticketing', access: 'jwt' },
  { prefix: '/payments', owner: 'G3', service: 'Billing', access: 'jwt' },
  { prefix: '/invoices', owner: 'G3', service: 'Billing', access: 'jwt' },
  { prefix: '/venue-charges', owner: 'G3', service: 'Billing', access: 'jwt' },
];

/**
 * Same list and order as the Users service (users-service/src/lib.js). Every account has "client";
 * "promoter", "venue-manager" and "admin" are added on top. People who are not signed in are guests and
 * have no roles. Promoters run events (G2); venue managers own venues (G5 Places).
 */
export const ROLES = ['client', 'promoter', 'venue-manager', 'admin'] as const;
export type Role = (typeof ROLES)[number];
/** Roles an admin can grant or remove: "client" is always kept. */
export const GRANTABLE_ROLES = ['promoter', 'venue-manager', 'admin'] as const satisfies readonly Role[];

export const ROLE_INFO: Record<Role, { label: string; description: string; tone: string }> = {
  client: { label: 'Client', description: 'Browse events, reserve tickets, pay and review. Every account has it.', tone: 'bg-sky-50 text-sky-800 ring-sky-200' },
  promoter: { label: 'Promoter', description: 'Run events (Event studio): create drafts, book a place, publish, set ticket prices, postpone or cancel, read reviews and pay for rooms.', tone: 'bg-emerald-50 text-emerald-800 ring-emerald-200' },
  'venue-manager': { label: 'Venue manager', description: 'Own venues in Places (G5): add, edit, unlist and remove them, and see or cancel their bookings.', tone: 'bg-violet-50 text-violet-800 ring-violet-200' },
  admin: { label: 'Admin', description: 'Manage accounts and roles, and see the activity log and system tools.', tone: 'bg-amber-50 text-amber-900 ring-amber-200' },
};

export function ownerOf(path: string): GatewayDomain | undefined {
  const clean = path.split('?')[0];
  return GATEWAY_DOMAINS.filter((d) => !d.prefix.includes('{'))
    .filter((d) => clean === d.prefix || clean.startsWith(d.prefix + '/'))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
}
