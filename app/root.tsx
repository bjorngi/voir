import { useEffect } from "react";
import { OfflineLayer } from "~/lib/offline/OfflineLayer";
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
} from "react-router";
import type { Route } from "./+types/root";

import "./app.css";

export const links: Route.LinksFunction = () => [
  { rel: "preconnect", href: "https://fonts.googleapis.com" },
  { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
  {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap",
  },
  // PWA: the web app manifest + iOS home-screen icon.
  { rel: "manifest", href: "/manifest.webmanifest" },
  { rel: "apple-touch-icon", href: "/icons/apple-touch-icon.png" },
];

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full">
      <head>
        <meta charSet="utf-8" />
        {/* viewport-fit=cover + black-translucent below let the
            installed PWA draw under the iOS status bar; the body
            pads down with env(safe-area-inset-top) in app.css. */}
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        <meta name="theme-color" content="#0b0d10" />
        {/* Installed-app mode. `mobile-web-app-capable` is the
            standard spelling (Chrome warns about the apple-prefixed one
            alone); both are kept because iOS still reads its own. */}
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <meta name="apple-mobile-web-app-title" content="Voir" />
        <Meta />
        <Links />
      </head>
      <body className="h-full overflow-hidden bg-neutral-950 text-neutral-100">
        {children}
        <Scripts />
        {/* PWA: register the service worker once the page has
            loaded. It only touches same-origin document
            navigations (network-first + offline fallback); see
            public/sw.js. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "if ('serviceWorker' in navigator) { window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js'); }); }",
          }}
        />
      </body>
    </html>
  );
}

export default function App() {
  return (
    <>
      {/* Offline mode (docs/offline.md): the boot probe, document
          cache-on-visit, outbox flush triggers, and the honesty
          banner/strips. Renders nothing online. */}
      <OfflineLayer />
      <Outlet />
    </>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let message = "Oops!";
  let details = "An unexpected error occurred.";
  let stack: string | undefined;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? "404" : "Error";
    details =
      error.status === 404
        ? "The requested page could not be found."
        : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  // Report to faro: errors caught by React Router boundaries never
  // reach window.onerror (React swallows them), so without this the
  // "Oops!" page is invisible in the frontend telemetry — the user
  // hits exactly that blind spot when a server 500 renders this
  // boundary (faro shows nothing; only the Tempo server span knows).
  // The lazy import keeps the faro SDK out of the SSR graph —
  // effects only run in the browser.
  useEffect(() => {
    void import("./faro").then((m) =>
      m.reportBoundaryError(error, {
        // status for route-error Responses, message for thrown Errors
        status: isRouteErrorResponse(error) ? String(error.status) : undefined,
      }),
    );
  }, [error]);

  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-2xl font-semibold">{message}</h1>
      <p className="mt-2 text-neutral-400">{details}</p>
      {stack && (
        <pre className="mt-4 overflow-x-auto rounded bg-neutral-900 p-3 text-xs text-neutral-300">
          <code>{stack}</code>
        </pre>
      )}
    </main>
  );
}
