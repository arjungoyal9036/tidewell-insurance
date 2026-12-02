import { useEffect, useState, type ReactNode } from "react";
import { BrowserRouter, Link, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { loadSession, logout, type Role, type User } from "./api.ts";
import { PermissionDenied } from "./ui.tsx";
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { BRAND } from "./content.ts";
import { BellIcon, CardIcon, ChartIcon, ClaimIcon, CogIcon, GridIcon, Logo, QuoteIcon, ShieldIcon, UserIcon, UsersIcon } from "./icons.tsx";
import { PublicSite } from "./public/Site.tsx";
import { Dashboard } from "./pages/dashboard.tsx";
import { Billing, ClaimDetail, Claims, ClientProfile, MyClients, Notifications, Policies, PolicyDetail, Profile, Quotes } from "./pages/insurance.tsx";
import { Audit, Products, Settings, Underwriting, Users } from "./pages/admin.tsx";

const NAV: { to: string; label: string; roles: Role[]; icon: ReactNode; group?: string }[] = [
  { to: "/", label: "Overview", roles: ["client", "agent", "admin"], icon: <GridIcon size={18} /> },
  { to: "/clients", label: "My clients", roles: ["agent"], icon: <UsersIcon size={18} /> },
  { to: "/quotes", label: "Quotes", roles: ["client", "agent"], icon: <QuoteIcon size={18} /> },
  { to: "/policies", label: "Policies", roles: ["client", "agent", "admin"], icon: <ShieldIcon size={18} /> },
  { to: "/claims", label: "Claims", roles: ["client", "agent", "admin"], icon: <ClaimIcon size={18} /> },
  { to: "/billing", label: "Billing", roles: ["client", "agent", "admin"], icon: <CardIcon size={18} /> },
  { to: "/notifications", label: "Notifications", roles: ["client", "agent", "admin"], icon: <BellIcon size={18} /> },
  { to: "/profile", label: "Profile", roles: ["client"], icon: <UserIcon size={18} /> },
  { to: "/admin/users", label: "Users", roles: ["admin"], icon: <UsersIcon size={18} />, group: "Administration" },
  { to: "/admin/products", label: "Products", roles: ["admin"], icon: <ShieldIcon size={18} />, group: "Administration" },
  { to: "/admin/underwriting", label: "Underwriting", roles: ["admin"], icon: <ChartIcon size={18} />, group: "Administration" },
  { to: "/admin/audit", label: "Audit", roles: ["admin"], icon: <ClaimIcon size={18} />, group: "Administration" },
  { to: "/admin/settings", label: "Settings", roles: ["admin"], icon: <CogIcon size={18} />, group: "Administration" },
];

/** Route guard by role (AC-UI-02). The backend enforces the same rules; this only avoids dead ends. */
export function Guard({ user, roles, children }: { user: User; roles: Role[]; children: ReactNode }) {
  return roles.includes(user.role) ? <>{children}</> : <PermissionDenied />;
}

function AppShell({ user }: { user: User }) {
  const r = (roles: Role[], el: ReactNode) => <Guard user={user} roles={roles}>{el}</Guard>;
  const ALL: Role[] = ["client", "agent", "admin"];
  const items = NAV.filter((n) => n.roles.includes(user.role));
  const location = useLocation();
  const initials = user.name.split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  return (
    <div className="layout">
      <nav className="sidebar" aria-label="App">
        <Link to="/" className="brand-link"><Logo /> <span>{BRAND.name}</span></Link>
        {items.map((n, i) => (
          <div key={n.to}>
            {n.group && n.group !== items[i - 1]?.group && <div className="nav-group">{n.group}</div>}
            <NavLink to={n.to} end={n.to === "/"}>{n.icon}<span>{n.label}</span></NavLink>
          </div>
        ))}
        <div className="me">
          <span className="avatar" aria-hidden="true">{initials}</span>
          <div>
            <div>{user.name}</div>
            <div className="muted small">{user.role === "client" ? "Policyholder" : user.role === "agent" ? "Agent" : "Administrator"}</div>
          </div>
          <button className="link small" onClick={() => void logout()}>Sign out</button>
        </div>
      </nav>
      <main className="app-main">
        <ErrorBoundary resetKey={location.pathname}>
        <Routes>
          <Route path="/" element={<Dashboard user={user} />} />
          <Route path="/clients" element={r(["agent"], <MyClients />)} />
          <Route path="/clients/:id" element={r(["agent", "admin"], <ClientProfile />)} />
          <Route path="/quotes" element={r(["client", "agent"], <Quotes user={user} />)} />
          <Route path="/policies" element={r(ALL, <Policies />)} />
          <Route path="/policies/:id" element={r(ALL, <PolicyDetail user={user} />)} />
          <Route path="/claims" element={r(ALL, <Claims user={user} />)} />
          <Route path="/claims/:id" element={r(ALL, <ClaimDetail user={user} />)} />
          <Route path="/billing" element={r(ALL, <Billing user={user} />)} />
          <Route path="/notifications" element={r(ALL, <Notifications />)} />
          <Route path="/profile" element={r(["client"], <Profile user={user} />)} />
          <Route path="/admin/users" element={r(["admin"], <Users />)} />
          <Route path="/admin/products" element={r(["admin"], <Products />)} />
          <Route path="/admin/underwriting" element={r(["admin"], <Underwriting />)} />
          <Route path="/admin/audit" element={r(["admin"], <Audit />)} />
          <Route path="/admin/settings" element={r(["admin"], <Settings />)} />
          <Route path="*" element={<div className="state empty">Page not found. <Link to="/">Go to your overview</Link>.</div>} />
        </Routes>
        </ErrorBoundary>
      </main>
    </div>
  );
}

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [error, setError] = useState(false);
  useEffect(() => {
    loadSession().then(setUser).catch(() => setError(true));
  }, []);

  if (error) return <div className="state error" role="alert">The service is unavailable. Please try again shortly.</div>;
  if (user === undefined) return <div className="boot" aria-busy="true"><Logo size={40} /></div>;
  return (
    <BrowserRouter>
      <ErrorBoundary>{user ? <AppShell user={user} /> : <PublicSite />}</ErrorBoundary>
    </BrowserRouter>
  );
}
