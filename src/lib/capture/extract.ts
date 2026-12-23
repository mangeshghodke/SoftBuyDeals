// JS injected into Amazon.in via a bookmarklet from the admin capture page.
// Reads the already-rendered product page DOM and posts the result back to
// the admin capture page through window.opener.postMessage.
// Selectors verified against live amazon.in (Aug 2026) for BOTH layouts:
//   mobile (atfRedesignV2): #title, #main-image[data-a-hires],
//     .carousel-alt-img[data-a-hires], .priceToPay, .apex-basisprice-value,
//     #averageCustomerReviews_feature_div .a-icon-alt
//   desktop (legacy ids kept): #productTitle, #landingImage[data-old-hires],
//     #altImages img[data-a-hires], #corePrice_feature_div, #acrPopover
// The script polls until product content appears (up to ~5s) so Capture also
// works right after a page reload. Keep selectors here in one place.

export const ASSOCIATES_TAG = 'softbuydeal0e-21';
export const ORIGIN = 'https://softbuydeals.in';

export function CAPTURE_SCRIPT(tag: string = ASSOCIATES_TAG, origin: string = ORIGIN): string {
  return `(function () {
  var TAG = '${tag}';
  var TARGET_ORIGIN = '${origin}';
  var posted = false;
  function post(payload) {
    if (posted) return;
    posted = true;
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(payload, TARGET_ORIGIN);
      } else {
        try {
          sessionStorage.setItem('sbd_captured_product', JSON.stringify(payload));
        } catch (e) {}
      }
    } catch (e) {
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage({ error: String(e && e.message || e) }, TARGET_ORIGIN);
        }
      } catch (e2) {}
    }
  }

  function q(sel) {
    try { return document.querySelector(sel); } catch (e) { return null; }
  }
  function qa(sel) {
    try { return Array.prototype.slice.call(document.querySelectorAll(sel)); } catch (e) { return []; }
  }
  function txt(el) {
    return el ? (el.textContent || '').replace(/\\s+/g, ' ').trim() : '';
  }
  function pickText(sels) {
    for (var i = 0; i < sels.length; i++) {
      var t = txt(q(sels[i]));
      if (t) return t;
    }
    return '';
  }
  function pickAttr(sels, name) {
    for (var i = 0; i < sels.length; i++) {
      var el = q(sels[i]);
      if (el) { var v = (el.getAttribute(name) || '').trim(); if (v) return v; }
    }
    return '';
  }
  function cleanPrice(t) {
    var v = t.replace(/[^0-9,.\\u20B9]/g, '').replace(/^\\u20B9/, '\\u20B9 ').trim();
    return v.replace(/\\.00(?!\\d)\\s*$/, '');
  }

  function run() {
    var title = pickText(['#productTitle', 'h1#title', '#title']);

    var price = cleanPrice(pickText([
      '.priceToPay .a-offscreen',
      '#corePrice_feature_div .a-offscreen'
    ]));
    if (!price) {
      var sym = txt(q('.priceToPay .a-price-symbol')) || '\\u20B9';
      var whole = txt(q('.priceToPay .a-price-whole')) || '';
      if (whole) price = cleanPrice(sym + whole);
    }
    if (!price) price = cleanPrice(pickText(['#apex-pricetopay-accessibility-label']));

    var mrp = cleanPrice(pickText([
      '.apex-basisprice-value .a-offscreen',
      '.apex-basisprice-offscreen-label',
      '#corePrice_feature_div .basisPrice .a-offscreen',
      '#corePrice_feature_div span.a-text-price .a-offscreen'
    ]));

    var ratingEl = q('#acrPopover .a-icon-alt') ||
                   q('#averageCustomerReviews_feature_div .a-icon-alt');
    if (!ratingEl) {
      var alts = qa('.a-icon-alt');
      for (var i = 0; i < alts.length; i++) {
        if (/out of 5 stars/i.test(txt(alts[i]))) { ratingEl = alts[i]; break; }
      }
    }
    if (!ratingEl) ratingEl = q('#acrPopover');
    var rating = (txt(ratingEl).match(/[\\d.]+/) || [''])[0];

    var images = [];
    var seen = {};
    function toHiRes(url) {
      return url.replace(/\\._[^.]*\\.(jpg|png|webp)$/i, '._AC_UF1000,1000_QL80_.$1');
    }
    function imgId(url) {
      var m = url.match(/\\/images\\/I\\/([^./_]+)/i);
      return m ? m[1].replace(/%2b/gi, '+') : '';
    }
    function baseKey(url) {
      var id = imgId(url);
      return id ? 'id:' + id : url;
    }
    function pickSrc(el) {
      var attrs = ['data-a-hires', 'data-a-image-source', 'data-old-hires', 'data-src', 'src'];
      for (var i = 0; i < attrs.length; i++) {
        var v = el.getAttribute(attrs[i]);
        if (v && v.indexOf('data:') !== 0) return v;
      }
      return '';
    }
    function isVideoUrl(url) {
      return /(PKdp|PKmb|PKplay|play-button|play-icon|video)/i.test(url);
    }
    function pushImg(url) {
      url = (url || '').replace(/\\s/gi, '');
      if (!url || url.indexOf('data:') === 0) return;
      if (isVideoUrl(url)) return;
      if (imgId(url) === '') return;
      var key = baseKey(url);
      if (seen[key]) return;
      seen[key] = true;
      images.push(toHiRes(url));
    }
    function colorImageUrls() {
      var out = [];
      var scripts = qa('script');
      for (var s = 0; s < scripts.length && out.length < 3; s++) {
        var t = scripts[s].textContent || '';
        if (t.indexOf('colorImages') === -1) continue;
        var re = /"hiRes":"(https:\\/\\/m\\.media-amazon\\.com\\/images\\/I\\/[^"]+)"/g;
        var m;
        while ((m = re.exec(t)) !== null && out.length < 3) out.push(m[1]);
      }
      return out;
    }
    var main = pickAttr(['#main-image', '#landingImage'], 'data-a-hires') ||
               pickAttr(['#main-image', '#landingImage'], 'data-old-hires') ||
               pickAttr(['#main-image', '#landingImage'], 'src');
    pushImg(main);
    var jsonImages = colorImageUrls();
    for (var ji = 0; ji < jsonImages.length && images.length < 3; ji++) {
      pushImg(jsonImages[ji]);
    }
    if (images.length < 3) {
      var altEls = qa(
        '#altImages img, #altImages [data-a-hires], #altImages [data-a-image-source], ' +
        '#altImages [data-old-hires], #altImages [data-src], ' +
        '[class*="carousel-alt-img"], ' +
        'img.a-lazy-loaded[data-src], img.product-image[data-src]'
      );
      for (var j = 0; j < altEls.length && images.length < 3; j++) {
        pushImg(pickSrc(altEls[j]));
      }
    }

    var asin = '';
    var m = (window.location.href || '').match(/\\/([A-Z0-9]{10})(?:[\\/?]|$)/);
    if (m) asin = m[1];
    if (!asin) {
      var fling = document.querySelector('[data-fling-asin]');
      if (fling) asin = fling.getAttribute('data-fling-asin') || '';
    }

    var category = '';
    (function () {
      var bc = q('#wayfinding-breadcrumbs_feature_div') || q('[class*="dpBreadcrumb"]');
      if (bc) {
        var first = bc.querySelector('a');
        if (first) { category = txt(first); return; }
      }
      var b = pickText(['#wayfinding-breadcrumbs_feature_div', '#breadcrumb']);
      if (b) {
        var parts = b.split('›');
        category = (parts[0] || '').trim();
      }
    })();

    var coupon = '';
    (function () {
      var els = qa('#pqv-price-coupon-message, #coupons-card-sub-heading-before-apply, [id^="couponText"], #coupons_feature_div');
      for (var i = 0; i < els.length; i++) {
        var m2 = txt(els[i]).match(/Apply\\s+(₹\\s?[\\d,.]+|[.\\d]+%)(?:\\s+off)?\\s+coupon/i);
        if (m2) { coupon = m2[0]; return; }
      }
      for (var j = 0; j < els.length; j++) {
        var t = txt(els[j]);
        var m3 = t.match(/Save\\s+(₹\\s?[\\d,.]+|[.\\d]+%)(?:\\s+off)?\\s+now/i);
        if (m3) { coupon = 'Apply ' + m3[1].trim() + ' coupon'; return; }
        var m4 = t.match(/([\\d.]+%|[₹][\\d,.]+)\\s+off\\s+coupon/i);
        if (m4) { coupon = 'Apply ' + m4[1].trim() + ' coupon'; return; }
      }
    })();

    var excludedMsg = '';
    var frequentReturn = false;
    (function () {
      function isHidden(el) {
        if (!el) return true;
        try {
          if (el.getAttribute('hidden') !== null) return true;
          var n = el;
          while (n && n.nodeType === 1) {
            var c = n.className || '';
            if (typeof c === 'string' && /\\baok-hidden\\b|\\bamzn-ss-hidden-content\\b|\\ba-hidden\\b|\\bamzn-ss-hidden\\b/.test(c)) return true;
            try {
              var s = window.getComputedStyle(n);
              if (s.display === 'none' || s.visibility === 'hidden') return true;
            } catch (e) {}
            n = n.parentNode;
          }
        } catch (e) {}
        return false;
      }
      var ssText = '';
      (function () {
        var ss = q('#amzn-ss-wrap');
        if (!ss) return;
        var parts = [];
        function collect(el) {
          if (el.nodeType === 3) { parts.push(el.nodeValue); return; }
          if (el.nodeType !== 1) return;
          if (isHidden(el)) return;
          var tag = el.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE') return;
          for (var i = 0; i < el.childNodes.length; i++) collect(el.childNodes[i]);
        }
        collect(ss);
        ssText = parts.join(' ').replace(/\\s+/g, ' ').trim();
      })();
      if (/frequently\\s+return/i.test(ssText)) frequentReturn = true;
      var m = ssText.match(/[^\\n]{0,80}excluded from the Amazon Associates Program[^\\n]{0,120}/i) ||
              ssText.match(/[^\\n]{0,80}not (?:eligible|available) for the (?:Amazon )?Associates Program[^\\n]{0,120}/i);
      if (m) excludedMsg = m[0].trim();
    })();

    var empty = !title && !price && !mrp && !images.length;
    var rawUrl = (window.location.href || '').split('#')[0];
    var affiliateUrl = /[?&]tag=/i.test(rawUrl)
      ? rawUrl
      : (asin
          ? 'https://www.amazon.in/dp/' + asin
          : (rawUrl || '').split('?')[0]) + '?tag=' + TAG + '&linkCode=osi&th=1&psc=1';
    var wasTracking = /[?&](?:ref|pd_rd_|pf_rd_|content-id|_encoding|th|psc)=/.test(rawUrl);
    var amazonUrl = asin
      ? 'https://www.amazon.in/dp/' + asin
      : (rawUrl || '').split('?')[0];
    if (frequentReturn) {
      post({
        error: 'Frequently returned item - Amazon has disabled the affiliate Get Link for this product. Consider linking to a similar product with a lower return rate.',
        frequentlyReturned: true,
        debug: { docTitle: (document.title || '').slice(0, 120) }
      });
      return;
    }
    if (excludedMsg) {
      post({
        error: 'This product is excluded from the Amazon Associates Program. Please link to a related product or category instead.',
        excluded: true,
        debug: {
          docTitle: (document.title || '').slice(0, 120),
          excludedText: excludedMsg
        }
      });
      return;
    }

    var payload = {
      title: title,
      price: price,
      originalPrice: mrp,
      rating: rating,
      imageUrl: images[0] || '',
      imageUrl2: images[1] || '',
      imageUrl3: images[2] || '',
      amazonUrl: amazonUrl,
      affiliateUrl: affiliateUrl,
      asin: asin,
      coupon: coupon,
      category: category,
      empty: empty,
      debug: {
        docTitle: (document.title || '').slice(0, 120),
        readyState: document.readyState,
        hasTitleEl: !!document.querySelector('#title, #productTitle'),
        hasPriceEl: !!document.querySelector('.priceToPay, #corePrice_feature_div'),
        hasImageEl: !!document.querySelector('#main-image, #landingImage'),
        wasTracking: !!wasTracking,
        isRobotCheck: /Robot Check|Enter the characters|Type the characters/i.test(document.title + ' ' + document.body.innerText)
      }
    };
    post(payload);
  }

  var attempts = 0;
  function tryRun() {
    attempts++;
    var hasContent = q('#title, #productTitle, #main-image, #landingImage, #corePrice_feature_div, .priceToPay');
    var hasStripe = q('#amzn-ss-wrap');
    var ready = hasContent && (hasStripe || attempts >= 6);
    if (ready || attempts >= 20) {
      run();
    } else {
      setTimeout(tryRun, 250);
    }
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(tryRun, 0);
  } else {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(tryRun, 0); });
  }
})()`;
}
