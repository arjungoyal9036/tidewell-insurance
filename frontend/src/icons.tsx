import type { ReactNode } from "react";

const Svg = ({ children, size = 24, label }: { children: ReactNode; size?: number; label?: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
    {children}
  </svg>
);

export const Logo = ({ size = 28 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <path d="M16 2 4 7v8c0 7.2 5 13 12 15 7-2 12-7.8 12-15V7L16 2Z" fill="var(--sea)" />
    <path d="M8 18c2.2-2 4.4-2 6.6 0s4.4 2 6.6 0 2.4-1.4 2.8-1.7M8 22.5c2.2-2 4.4-2 6.6 0s4.4 2 6.6 0" stroke="var(--foam)" strokeWidth="2" fill="none" strokeLinecap="round" />
    <circle cx="21" cy="11" r="2.4" fill="var(--coral)" />
  </svg>
);

export const HomeIcon = (p: { size?: number }) => <Svg {...p}><path d="M3 11 12 4l9 7" /><path d="M5 10v10h14V10" /><path d="M10 20v-6h4v6" /></Svg>;
export const CarIcon = (p: { size?: number }) => <Svg {...p}><path d="M3 16v-3l2-5h14l2 5v3" /><path d="M3 16h18v3H3z" /><circle cx="7.5" cy="16.5" r="1.5" /><circle cx="16.5" cy="16.5" r="1.5" /></Svg>;
export const LifeIcon = (p: { size?: number }) => <Svg {...p}><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" /></Svg>;
export const ShieldIcon = (p: { size?: number }) => <Svg {...p}><path d="M12 3 5 6v6c0 4.4 3 8 7 9 4-1 7-4.6 7-9V6l-7-3Z" /><path d="m9 12 2 2 4-4" /></Svg>;
export const ClaimIcon = (p: { size?: number }) => <Svg {...p}><path d="M7 3h7l5 5v13H7z" /><path d="M14 3v5h5" /><path d="M10 13h6M10 17h4" /></Svg>;
export const CardIcon = (p: { size?: number }) => <Svg {...p}><rect x="3" y="6" width="18" height="13" rx="2" /><path d="M3 10h18M7 15h3" /></Svg>;
export const BellIcon = (p: { size?: number }) => <Svg {...p}><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2Z" /><path d="M10 20a2 2 0 0 0 4 0" /></Svg>;
export const UserIcon = (p: { size?: number }) => <Svg {...p}><circle cx="12" cy="8" r="4" /><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6" /></Svg>;
export const GridIcon = (p: { size?: number }) => <Svg {...p}><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></Svg>;
export const QuoteIcon = (p: { size?: number }) => <Svg {...p}><path d="M4 5h16v11H8l-4 4V5Z" /><path d="M9 10h6" /></Svg>;
export const UsersIcon = (p: { size?: number }) => <Svg {...p}><circle cx="9" cy="8" r="3.5" /><path d="M3 20c1-3.5 3.4-5 6-5s5 1.5 6 5" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 15c1.8.6 3 2.2 3.5 5" /></Svg>;
export const ChartIcon = (p: { size?: number }) => <Svg {...p}><path d="M4 20V4M4 20h16" /><path d="m8 15 3-4 3 2 5-6" /></Svg>;
export const CogIcon = (p: { size?: number }) => <Svg {...p}><circle cx="12" cy="12" r="3" /><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" /></Svg>;
export const ClockIcon = (p: { size?: number }) => <Svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></Svg>;
export const CheckIcon = (p: { size?: number }) => <Svg {...p}><path d="m5 12 5 5 9-10" /></Svg>;
export const XIcon = (p: { size?: number }) => <Svg {...p}><path d="M6 6l12 12M18 6 6 18" /></Svg>;
export const ArrowIcon = (p: { size?: number }) => <Svg {...p}><path d="M5 12h14M13 6l6 6-6 6" /></Svg>;
export const SparkIcon = (p: { size?: number }) => <Svg {...p}><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6" /></Svg>;

export const PRODUCT_ICON = { home: HomeIcon, auto: CarIcon, life: LifeIcon } as const;
