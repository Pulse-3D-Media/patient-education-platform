import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";

// Inter everywhere, matching the live Pulse 3D site. No monospace font is
// loaded on purpose: the rules file forbids one anywhere in the interface.
const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

// No title here on purpose: each staff layout names its pages ("People · Pulse 3D"),
// the landing page names itself, and the patient's pages and the calm pages put
// their own title in the page, one per state, so no extra request is needed.
export const metadata: Metadata = {
  description: "Surgical patient education animations from Pulse 3D Media.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
