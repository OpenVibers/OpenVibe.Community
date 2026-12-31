/* OpenVibe.Community's home: "Across OpenVibe" is a glimpse of the same feed as /pulse and the menu's Feed (12-12, the
   owner: "Pulse and Feed should be the same"): the shared component (openvibe-shared/ov-home.js, OpenVibeHome.feed with
   glimpse), on Community's own feed proxy. The script is asked for only when the section comes within 800 px; the rows
   the server drew stay for a reader without script, and stay if the feed does not answer. */
(function () {
  'use strict';
  // The server names its pinned Shared copy on this script, just as it does on /pulse.
  var homeSrc = document.currentScript && document.currentScript.getAttribute('data-ov-home-src');
  var section = document.getElementById('pulse');
  if (!section) return;
  var rows = section.querySelector('.ovk-list');
  var on = false;
  // These are the installed pin's addresses, the same as /pulse and the navbar.
  var siblings = {};
  try { siblings = JSON.parse(section.getAttribute('data-ov-sibling') || '{}') || {}; } catch (e) { siblings = {}; }

  function token() {
    var m = String(document.cookie || '').match(/(?:^|;\s*)ov_token=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : null;
  }
  function draw() {
    var H = window.OpenVibeHome;
    if (on || !H || typeof H.feed !== 'function' || H.glimpse !== true) return;
    on = true;
    var box = document.createElement('div');
    box.className = 'cm-pulse-glimpse';
    box.hidden = true;
    section.insertBefore(box, rows || null);
    var wide = window.matchMedia && window.matchMedia('(min-width: 1100px)').matches;
    var mid = window.matchMedia && window.matchMedia('(min-width: 700px)').matches;
    try {
      H.feed(box, {
        frameBase: '/api/v1',
        token: token(),
        user: null,
        sibling: function (name) { return typeof siblings[name] === 'string' ? siblings[name] : '/shared/' + name; },
        glimpse: wide ? 4 : (mid ? 3 : 3),
        moreLabel: 'All of Pulse',
        moreHref: '/pulse',
        onMore: function () { location.href = '/pulse'; },
        mountIcons: function (scope) { try { if (window.OpenVibeIcons) window.OpenVibeIcons.mount(scope); } catch (e) { /* marks stay letters */ } },
        feedMissing: function () { box.remove(); if (rows) rows.style.display = ''; },
      });
      // The cards replace the rows once the first of them is on the list.
      var shown = function () {
        if (!box.querySelector('.ovfd-card')) return false;
        box.hidden = false;
        if (rows) rows.style.display = 'none';   // the kit's list is display: grid, which beats [hidden]
        return true;
      };
      if (!shown() && typeof MutationObserver === 'function') {
        var mo = new MutationObserver(function () { if (shown()) mo.disconnect(); });
        mo.observe(box, { childList: true, subtree: true });
        setTimeout(function () { mo.disconnect(); }, 15000);
      }
    } catch (e) { box.remove(); }
  }
  function load() {
    if (window.OpenVibeHome) { draw(); return; }
    var sc = document.querySelector('script[data-ov-home]');
    if (!sc) {
      if (!homeSrc) return; // No printed version: leave the server's rows alone.
      sc = document.createElement('script'); sc.src = homeSrc; sc.async = true; sc.setAttribute('data-ov-home', '1'); document.head.appendChild(sc);
    }
    sc.addEventListener('load', draw, { once: true });
  }
  if (typeof IntersectionObserver !== 'function') { load(); return; }
  var io = new IntersectionObserver(function (es) {
    if (es.some(function (e) { return e.isIntersecting; })) { io.disconnect(); load(); }
  }, { rootMargin: '800px 0px' });
  io.observe(section);
})();
