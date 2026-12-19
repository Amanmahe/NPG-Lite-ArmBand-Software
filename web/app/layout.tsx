import type { Metadata } from "next";
import Script from "next/script";
// Fonts are bundled with the app: no requests to a font server.
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/fraunces";
import "./globals.css";

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";

export const metadata: Metadata = {
  title: "NPG-Lite ArmBand",
  description: "EMG gesture recognition (TensorFlow Lite) with key press and drone control",
  icons: { icon: "data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 16 16%22%3E%3Ccircle cx=%228%22 cy=%228%22 r=%226%22 fill=%22%236f9ff2%22/%3E%3C/svg%3E" },
};

// Runs before any Next.js code: catches every uncaught error first, so it is
// shown only as a toast (lib/errors.ts) and never in Next.js's error overlay.
// (Chrome runs window listeners in the order they were added, so this must be
// the very first one.) Errors that happen before the app loads are queued.
const CATCH_ERRORS = `(function(){var q=window.__appErrors=[];function take(e,err){e.preventDefault();e.stopImmediatePropagation();var h=window.__appErrorHandler;if(h)h(err);else q.push(err);}
addEventListener("error",function(e){if(e instanceof ErrorEvent)take(e,e.error!=null?e.error:e.message);},true);
addEventListener("unhandledrejection",function(e){take(e,e.reason);},true);})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <script dangerouslySetInnerHTML={{ __html: CATCH_ERRORS }} />
      </head>
      <body>
        {/* TensorFlow.js + TFLite WebAssembly runtime + JSZip as globals (window.tf / tflite / JSZip) */}
        <Script src={`${BASE}/vendor/tf.min.js`} strategy="beforeInteractive" />
        <Script src={`${BASE}/vendor/tf-tflite.min.js`} strategy="beforeInteractive" />
        <Script src={`${BASE}/vendor/jszip.min.js`} strategy="beforeInteractive" />
        {children}
      </body>
    </html>
  );
}
