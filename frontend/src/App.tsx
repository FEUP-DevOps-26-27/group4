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
import { BillingPage, PromoterPage, ReviewsPage, TicketsPage, VenuesPage } from './pages/DomainPages';
import { ProfilePage } from './pages/ProfilePage';
import { AdminPage } from './pages/AdminPage';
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
    const needed = roles.filter((r) => r !== 'admin').map((r) => ROLE_INFO[r].label).join(' or ') || 'Admin';
    return (
      <Card>
        <EmptyState
          icon={<Lock className="size-6" />}
          title={`This area is for ${needed} accounts`}
          action={<Link to="/profile"><Button variant="secondary" size="sm">Find my account ID</Button></Link>}
        >
          Ask an admin to grant you the role, then sign in again.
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
              <Route path="promoter" element={<RequireAuth roles={['promoter', 'admin']}><PromoterPage /></RequireAuth>} />
              <Route path="venues" element={<RequireAuth roles={['venue-manager', 'admin']}><VenuesPage /></RequireAuth>} />
              <Route path="admin" element={<RequireAuth roles={['admin']}><AdminPage /></RequireAuth>} />
              <Route path="console" element={<ConsolePage />} />
              <Route path="status" element={<StatusPage />} />
              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        </AuthProvider>
      </ToastProvider>
    </BrowserRouter>
    </ErrorBoundary>
  );
}
