import { CAPTURE_SCRIPT, ASSOCIATES_TAG, ORIGIN } from './extract';

/**
 * Builds a bookmarklet URL from the capture script.
 * The bookmarklet is a single javascript: URL that, when clicked on an
 * Amazon.in product page, injects CAPTURE_SCRIPT and posts the result back
 * to the admin capture page via window.opener.postMessage.
 */
export function buildBookmarklet(tag: string = ASSOCIATES_TAG, origin: string = ORIGIN): string {
  const script = CAPTURE_SCRIPT(tag, origin);
  // Wrap in an IIFE and URL-encode for use as a bookmarklet.
  const js = `(function(){${script}})();`;
  return 'javascript:' + encodeURI(js);
}

/**
 * Returns an HTML anchor tag that can be dragged to the bookmarks bar.
 */
export function bookmarkletLink(tag: string = ASSOCIATES_TAG, origin: string = ORIGIN): string {
  const url = buildBookmarklet(tag, origin);
  return `<a href="${url}" class="sbd-capture-bookmarklet">Capture Product for SoftBuyDeals</a>`;
}
