import type { NextConfig } from "next";

/**
 * What the browser says about this app when a page of it asks another site
 * for something: nothing.
 *
 * An article's pictures are links to the site it came from (see
 * src/lib/article-images.ts), so the reader's browser fetches them from that
 * site. By default it names this app as the referrer, and sites that refuse
 * hotlinking answer 403: a saved article arrived with 27 pictures stored and
 * none shown. It also told every pictured site which reader its article was
 * being read in, which nobody needs to know.
 *
 * "same-origin", not "no-referrer": the app's requests to itself stay exactly
 * as they were. Under "no-referrer" they change too. Auth.js sends a sign-in
 * back to the page named in Referer, and the Fetch standard has the browser
 * send `Origin: null` on a POST made under that policy, which Next's Server
 * Action check (sign-in, sign-out) and the cookie check in /api/capture both
 * compare with the host and refuse.
 *
 * A header on every path, not a tag on the reader page: the router moves from
 * the queue to an article without loading a new document, so the policy that
 * applies is the one the first page arrived with, whichever page that was. A
 * header is also in force before the first byte of markup, and a copy of a
 * page kept by the service worker keeps its headers.
 */
export const REFERRER_POLICY = "same-origin";

const nextConfig: NextConfig = {
  devIndicators: false,
  allowedDevOrigins: ["192.168.178.58"],
  // jsdom/readability are CJS + rely on Node internals — keep them out of the bundle
  serverExternalPackages: ["jsdom", "@mozilla/readability", "resend"],
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [{ key: "Referrer-Policy", value: REFERRER_POLICY }],
      },
    ];
  },
};

export default nextConfig;
