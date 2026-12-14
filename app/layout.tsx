import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Storyboard Script Organizer Web',
  description: 'シナリオ・コンテ・ムービーの編集と書き出し',
  icons: { icon: (process.env.NEXT_PUBLIC_BASE_PATH ?? '') + '/favicon.svg' },
  appleWebApp: { capable: true, title: 'Storyboard' },
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="ja"><body>{children}</body></html>;
}
