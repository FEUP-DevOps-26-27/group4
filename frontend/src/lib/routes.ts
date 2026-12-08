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
  { prefix: '/events', owner: 'G2', service: 'Events', access: 'public', note: 'GET is public; writes need a JWT' },
  { prefix: '/promoters', owner: 'G2', service: 'Events', access: 'jwt' },
  { prefix: '/me', owner: 'G2', service: 'Events', access: 'jwt' },
  { prefix: '/reviews', owner: 'G1', service: 'Reviews', access: 'jwt' },
  { prefix: '/venues', owner: 'G5', service: 'Venues', access: 'jwt' },
  { prefix: '/reservations', owner: 'G3', service: 'Ticketing', access: 'jwt' },
  { prefix: '/tickets', owner: 'G3', service: 'Ticketing', access: 'jwt' },
  { prefix: '/ticketing', owner: 'G3', service: 'Ticketing', access: 'jwt' },
  { prefix: '/payments', owner: 'G3', service: 'Billing', access: 'jwt' },
  { prefix: '/invoices', owner: 'G3', service: 'Billing', access: 'jwt' },
  { prefix: '/venue-charges', owner: 'G3', service: 'Billing', access: 'jwt' },
];

export const ROLES = ['client', 'promoter', 'venue-manager', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_INFO: Record<Role, { label: string; description: string; tone: string }> = {
  client: { label: 'Client', description: 'Browse events, reserve tickets, pay and review.', tone: 'bg-sky-50 text-sky-800 ring-sky-200' },
  promoter: { label: 'Promoter', description: 'Create and manage events.', tone: 'bg-violet-50 text-violet-800 ring-violet-200' },
  'venue-manager': { label: 'Venue manager', description: 'Manage venues and venue charges.', tone: 'bg-emerald-50 text-emerald-800 ring-emerald-200' },
  admin: { label: 'Admin', description: 'Manage user roles across the platform.', tone: 'bg-amber-50 text-amber-900 ring-amber-200' },
};

export function ownerOf(path: string): GatewayDomain | undefined {
  const clean = path.split('?')[0];
  return GATEWAY_DOMAINS.filter((d) => !d.prefix.includes('{'))
    .filter((d) => clean === d.prefix || clean.startsWith(d.prefix + '/'))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
}
