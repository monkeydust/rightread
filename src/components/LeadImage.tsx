"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The picture at the top of an article (the page's `og:image`), when the
 * article body does not already hold it. `leadImageToShow` in
 * `lib/article-images.ts` makes that decision; this only draws it.
 *
 * It is a link to another site, like every image in the body, so it can fail:
 * the site refuses the request, the file has gone, or the phone is offline. A
 * picture that does not arrive removes itself, because a broken-image box
 * above the first paragraph is worse than no picture.
 */
export function LeadImage({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLImageElement>(null);

  // The server sends the <img>, so it can have failed before this component
  // was listening for the error. `complete` with no width is that case.
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) setFailed(true);
  }, []);

  if (failed) return null;

  return (
    // A plain <img>, not next/image: the address is on a site we know nothing
    // about, and next/image would make this server fetch and re-encode it.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={ref}
      className="reader-lead"
      src={src}
      alt=""
      decoding="async"
      // The original site learns nothing about where its picture is shown,
      // and sites that refuse other sites' pages usually allow no referrer.
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}
