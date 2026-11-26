import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { useMe } from './api/hooks';
import { Layout } from './components/Layout';
import { Spinner } from './components/ui';
import { AdminPage } from './pages/admin/AdminPage';
import { DashboardPage } from './pages/dashboard/DashboardPage';
import { FilePage } from './pages/FilePage';
import { HomePage } from './pages/HomePage';
import { LoginPage, RegisterPage } from './pages/AuthPages';
import { NotFoundPage } from './pages/NotFoundPage';
import { ShareRedeemPage } from './pages/ShareRedeemPage';

/** UX-only route guard; every endpoint is authorised server-side. */
function RequireUser({ admin, children }: { admin?: boolean; children: ReactNode }) {
  const { data, isLoading } = useMe();
  const location = useLocation();
  if (isLoading) return <Spinner />;
  if (!data?.user) return <Navigate to={`/login?redirect=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  if (admin && data.user.role !== 'ADMIN') return <NotFoundPage />;
  return <>{children}</>;
}

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<HomePage />} />
        <Route path="login" element={<LoginPage />} />
        <Route path="register" element={<RegisterPage />} />
        <Route path="f/:publicId" element={<FilePage />} />
        <Route path="s" element={<ShareRedeemPage />} />
        <Route
          path="dashboard"
          element={
            <RequireUser>
              <DashboardPage />
            </RequireUser>
          }
        />
        <Route
          path="admin"
          element={
            <RequireUser admin>
              <AdminPage />
            </RequireUser>
          }
        />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
