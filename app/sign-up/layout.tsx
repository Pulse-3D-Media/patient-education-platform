import type { Metadata } from "next";
import { LandingProviders } from "@/components/landing/LandingFrame";

/** The sign-up page is the landing page with its "Set up a clinic" tab open: Clerk's provider and the staff fonts (components/landing/LandingFrame.tsx). */
export default function SignUpLayout({ children }: LayoutProps<"/sign-up">) {
  return <LandingProviders>{children}</LandingProviders>;
}

/**
 * Browser tab titles: each page under here names itself ("People" becomes
 * "People · Pulse 3D"), and a page that does not gets "Sign up · Pulse 3D".
 */
export const metadata: Metadata = { title: { template: "%s · Pulse 3D", default: "Sign up · Pulse 3D" } };
