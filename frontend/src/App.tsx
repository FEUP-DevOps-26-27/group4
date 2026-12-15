import { Component, type ReactNode } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { Compass, Lock } from 'lucide-react';
import { AuthProvider, useAuth } from './lib/auth';
import { ROLE_INFO, type Role } from './lib/routes';
import { ToastProvider } from './lib/toast';
import { Shell } from './components/Shell';
import { Button, Card, EmptyState, Spinner } from './components/ui';
import { AuthPage } from './pages/AuthPage';
import { HomePage } from './pages/HomePage';
import { EventsPage } from './pages/EventsPage';
import { BillingPage, ReviewsPage, TicketsPage } from './pages/DomainPages';
import { EventStudioPage } from './pages/StudioPage';
import { MyVenuesPage, VenuesPage } from './pages/VenuesPages';
import { ProfilePage } from './pages/ProfilePage';
import { AdminUsersPage } from './pages/AdminPage';
import { ActivityPage } from './pages/ActivityPage';
import { ConsolePage } from './pages/ConsolePage';
import { StatusPage } from './pages/StatusPage';

function RequireAuth({ children, roles }: { children: ReactNode; roles?: Role[] }) {
  const { token, status, hasRole } = useAuth();
  const location = useLocation();
  if (!token) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  if (status === 'loading') {
    return <div className="grid min-h-[50vh] place-items-center"><Spinner className="size-6" /></div>;
  }
  if (roles && !hasRole(...roles)) {
    const adminOnly = roles.length === 1 && roles[0] === 'admin';
    const needed = roles.map((r) => ROLE_INFO[r].label).join(' or ');
    return (
      <Card>
        <EmptyState
          icon={<Lock className="size-6" />}
          title={`This area is for ${needed} accounts`}
          action={adminOnly
            ? <Link to="/"><Button variant="secondary" size="sm">Go home</Button></Link>
            : <Link to="/profile"><Button variant="secondary" size="sm">Find my account ID</Button></Link>}
        >
          {adminOnly ? 'Only admins can open it.' : 'Ask an admin to grant you access, then sign in again.'}
        </EmptyState>
      </Card>
    );
  }
  return <>{children}</>;
}

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="grid min-h-dvh place-items-center p-6">
        <Card className="max-w-md">
          <EmptyState title="Something broke on this page" action={<Button onClick={() => location.assign('/')}>Reload the app</Button>}>
            <span className="font-mono text-xs">{this.state.error.message}</span>
          </EmptyState>
        </Card>
      </div>
    );
  }
}

function NotFound() {
  return (
    <Card>
      <EmptyState icon={<Compass className="size-6" />} title="This page doesn’t exist" action={<Link to="/events"><Button size="sm">Go to events</Button></Link>}>
        The link may be broken or the page may have moved.
      </EmptyState>
    </Card>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
    <BrowserRouter>
      <ToastProvider>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<AuthPage mode="login" />} />
            <Route path="/register" element={<AuthPage mode="register" />} />
            <Route element={<Shell />}>
              <Route index element={<RequireAuth><HomePage /></RequireAuth>} />
              <Route path="events" element={<EventsPage />} />
              <Route path="tickets" element={<RequireAuth><TicketsPage /></RequireAuth>} />
              <Route path="billing" element={<RequireAuth><BillingPage /></RequireAuth>} />
              <Route path="reviews" element={<RequireAuth><ReviewsPage /></RequireAuth>} />
              <Route path="profile" element={<RequireAuth><ProfilePage /></RequireAuth>} />
              <Route path="studio" element={<RequireAuth roles={['promoter']}><EventStudioPage /></RequireAuth>} />
              <Route path="promoter" element={<Navigate to="/studio" replace />} />
              <Route path="venues" element={<RequireAuth roles={['promoter', 'venue-manager', 'admin']}><VenuesPage /></RequireAuth>} />
              <Route path="my-venues" element={<RequireAuth roles={['venue-manager']}><MyVenuesPage /></RequireAuth>} />
              {/* Admin area. The pages only hide what you cannot use: the Users service and the other
                  services enforce every rule themselves. */}
              <Route path="admin" element={<Navigate to="/admin/users" replace />} />
              <Route path="admin/users" element={<RequireAuth roles={['admin']}><AdminUsersPage /></RequireAuth>} />
              <Route path="admin/activity" element={<RequireAuth roles={['admin']}><ActivityPage /></RequireAuth>} />
              <Route path="console" element={<RequireAuth roles={['admin']}><ConsolePage /></RequireAuth>} />
              <Route path="status" element={<RequireAuth roles={['admin']}><StatusPage /></RequireAuth>} />
              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
    </ErrorBoundary>
  );
}
