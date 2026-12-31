import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "catmorc",
  description: "واجهة برمجية متوافقة مع OpenAI لنموذج catmorc 1.0",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ar" dir="rtl">
      <head>
        <meta property="og:title" content="catmorc" />
        <meta property="og:image" content="/og.jpg" />
        <meta property="og:image:type" content="image/jpeg" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta name="twitter:card" content="summary_large_image" />
      </head>
      <body>{children}</body>
    </html>
  );
}
