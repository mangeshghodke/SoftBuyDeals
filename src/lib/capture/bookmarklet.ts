import { CAPTURE_SCRIPT, ASSOCIATES_TAG } from './extract';

/**
 * Builds a bookmarklet URL from the capture script.
 * The bookmarklet is a single javascript: URL that, when clicked on an
 * Amazon.in product page, injects CAPTURE_SCRIPT, extracts product data,
 * and copies it to the clipboard as JSON.
 */
export function buildBookmarklet(tag: string = ASSOCIATES_TAG): string {
  const script = CAPTURE_SCRIPT(tag);
  const js = `(function(){${script}})();`;
  return 'javascript:' + encodeURI(js);
}

/**
 * Returns an HTML anchor tag that can be dragged to the bookmarks bar.
 */
export function bookmarkletLink(tag: string = ASSOCIATES_TAG): string {
  const url = buildBookmarklet(tag);
  return `<a href="${url}" class="sbd-capture-bookmarklet">Capture Product for SoftBuyDeals</a>`;
}
