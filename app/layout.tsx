import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "MicroStop — microstock batch agent",
  description:
    "An AI agent that QCs a batch of microstock images, writes titles and keywords, and prepares an upload-ready package.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
