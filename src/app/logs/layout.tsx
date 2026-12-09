import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

// Herramienta de soporte: no debe indexarse
export const metadata: Metadata = {
  robots: 'noindex, nofollow',
};

// Oculta /logs salvo que el flag (fijado en build) esté activo o sea desarrollo
export default function LogsLayout({ children }: { children: React.ReactNode }) {
  if (process.env.NODE_ENV === 'production' && process.env.NEXT_PUBLIC_ENABLE_LOGS_VIEW !== 'true') {
    notFound();
  }
  return children;
}
