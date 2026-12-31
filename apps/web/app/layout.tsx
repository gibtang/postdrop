import type { Metadata } from "next";
import { Inter } from "next/font/google";
import { Toaster } from "sonner";
import { Analytics } from "./analytics";
import { ownerAnalyticsLoaderScript } from "../lib/analytics-optout";
import "./globals.css";


const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });

// Prerender and runtime must agree on analytics env (issue #47): the GA loader
// below and the PostHog props are read at render time, and revalidation
// re-renders this layout in the running server — so a build that ran without
// the values self-heals within `revalidate` seconds instead of serving
// analytics-less HTML forever. Dynamic routes (auth, dashboard, artifact
// views) render per request and ignore this.
export const revalidate = 300;

export const metadata: Metadata = {
  metadataBase: new URL(process.env.BASE_URL ?? "https://thepostdrop.dev"),
  title: "Postdrop",
  description: "Share web-renderable artifacts from your agents — public links, no login needed",
  alternates: { canonical: "./" },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const gaId = process.env.GA_MEASUREMENT_ID;
  return (
    <html lang="en" className={inter.variable}>
      <body className="min-h-screen">
        {children}
        <Toaster position="top-right" richColors />
        <Analytics
          posthogKey={process.env.NEXT_PUBLIC_POSTHOG_KEY}
          posthogHost={process.env.NEXT_PUBLIC_POSTHOG_HOST}
        />
        {gaId && (
          // Owner opt-out loader: injects GA + config only when not opted out;
          // an armed visit emits zero GA requests (sets ga-disable-<id>).
          <script dangerouslySetInnerHTML={{ __html: ownerAnalyticsLoaderScript(gaId) }} />
        )}
      </body>
    </html>
  );
}
