import type { Metadata } from "next";
import type { ReactNode } from "react";
import localFont from "next/font/local";
import "./globals.css";

const pixel = localFont({
  src: "./fonts/press-start-2p.woff2",
  variable: "--font-pixel",
  weight: "400",
  display: "swap",
});

const inter = localFont({
  src: "./fonts/inter.woff2",
  variable: "--font-sans",
  weight: "100 900",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Synq — Sealed Dispute Voting",
  description:
    "Sealed jury voting for Synq disputes with verifiable on-chain outcomes on BNB Smart Chain Testnet.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${pixel.variable} ${inter.variable}`}>
      <body>{children}</body>
    </html>
  );
}
