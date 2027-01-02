/* OpenVibe.Community — progressive enhancement. Every page works without this file;
   it adds copy buttons, in-place browsing, deletes, and the create form's upload path. */
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  // A silent sign-in that found no session leaves ?sso=none behind — tidy the address bar.
  if (/[?&]sso=none\b/.test(location.search) && history.replaceState) {
    var u = new URL(location.href); u.searchParams.delete('sso');
    history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
  }

  // A paste's picture that failed (Community answers 503 while Media is briefly busy) is asked for again twice,
  // a few seconds apart, instead of staying drawn as its alt text until a reload (12-16). Setting the same
  // srcset and src starts a new request; a failed picture is never reused from the image cache.
  var isShot = function (img) { return img && img.tagName === 'IMG' && /\/screenshot(\?|$)/.test(img.getAttribute('src') || ''); };
  var retryShot = function (img) {
    var n = Number(img.getAttribute('data-retried') || 0);
    if (n >= 2) return;
    img.setAttribute('data-retried', String(n + 1));
    setTimeout(function () {
      var set = img.getAttribute('srcset');
      if (set) img.setAttribute('srcset', set);
      img.setAttribute('src', img.getAttribute('src'));
    }, n ? 8000 : 3000);
  };
  document.addEventListener('error', function (e) { if (isShot(e.target)) retryShot(e.target); }, true);
  $$('img').forEach(function (img) { if (isShot(img) && img.complete && !img.naturalWidth) retryShot(img); });

  // A dead avatar URL (old Live avatars, offline Media) falls back to the letter badge.
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.classList.contains('avatar')) return;
    var name = (img.parentNode && img.parentNode.textContent || '?').trim();
    var span = document.createElement('span'); span.className = 'avatar avatar-letter'; span.setAttribute('aria-hidden', 'true'); span.textContent = (name[0] || '?').toUpperCase();
    img.replaceWith(span);
  }, true);

  function flash(btn, text) {
    if (!btn) return;
    var old = btn.innerHTML; btn.innerHTML = '<i class="ovg-fill" data-ov-icon="check" aria-hidden="true"></i> ' + text;
    setTimeout(function () { btn.innerHTML = old; }, 1600);
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '-1000px';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy') ? resolve() : reject(new Error('copy failed')); } catch (e) { reject(e); }
      document.body.removeChild(ta);
    });
  }
  function api(path, opts) {
    opts = opts || {};
    var headers = opts.headers || {};
    if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(opts.json); }
    return fetch(path, { method: opts.method || 'GET', headers: headers, body: opts.body, credentials: 'same-origin' })
      .then(function (r) { return r.text().then(function (t) { var d = null; try { d = t ? JSON.parse(t) : null; } catch (e) { d = { error: t.slice(0, 200) }; } if (!r.ok) { var err = new Error((d && d.error) || ('Request failed (' + r.status + ')')); err.status = r.status; err.data = d; throw err; } return d; }); });
  }

  // ── Undo a delete, right on the paste ───────────────────────
  function showUndo(slug, undo) {
    var main = document.querySelector('main') || document.body;
    document.body.classList.add('paste-is-deleted');
    var bar = document.createElement('div');
    bar.className = 'paste-undo';
    bar.setAttribute('role', 'status');
    var words = document.createElement('span');
    var left = document.createElement('small');
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn btn-sm btn-primary'; btn.textContent = 'Undo';
    var away = document.createElement('a');
    away.href = '/my'; away.className = 'btn btn-sm'; away.textContent = 'Your pastes';
    words.textContent = 'Deleted. ';
    bar.append(words, btn, away, left);
    main.insertBefore(bar, main.firstChild);
    btn.focus({ preventScroll: true });
    var until = Date.parse(undo.until) || (Date.now() + 600000);
    var tick = function () {
      var s = Math.max(0, Math.round((until - Date.now()) / 1000));
      left.textContent = s > 0 ? 'Undo for ' + (s >= 60 ? Math.ceil(s / 60) + ' min' : s + ' s') : 'It is gone for good.';
      if (s <= 0) { clearInterval(timer); btn.disabled = true; }
    };
    var timer = setInterval(tick, 1000); tick();
    btn.addEventListener('click', function () {
      btn.disabled = true; btn.textContent = 'Bringing it back…';
      api(undo.restore || ('/api/pastes/' + encodeURIComponent(slug) + '/restore'), { method: 'POST', json: {} })
        .then(function (out) { clearInterval(timer); location.replace((out && out.url) || location.href); })
        .catch(function (err) { btn.textContent = 'Undo'; btn.disabled = false; left.textContent = err.message; });
    });
  }

  // ── Paste page ──────────────────────────────────────────────
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-copy-content],[data-copy-link],[data-delete]') : null;
    if (!t) return;
    if (t.hasAttribute('data-copy-content')) {
      var code = $('#paste-content');
      copyText(code ? code.textContent : '').then(function () { flash(t, 'Copied'); api('/api/pastes/' + encodeURIComponent(t.getAttribute('data-copy-content')) + '/copy', { method: 'POST', json: {} }).catch(function () {}); }).catch(function () { flash(t, 'Select and copy'); });
    } else if (t.hasAttribute('data-copy-link')) {
      copyText(t.getAttribute('data-copy-link')).then(function () { flash(t, 'Link copied'); }).catch(function () {});
    } else if (t.hasAttribute('data-delete')) {
      // 2026-11-12 (the owner: "a short undo time period on deletion, and undo right on it"): no "are you sure";
      // the paste greys out where it is, with Undo on it for the ten minutes the server keeps it.
      var slug = t.getAttribute('data-delete');
      t.disabled = true;
      api('/api/pastes/' + encodeURIComponent(slug), { method: 'DELETE' })
        .then(function (out) { if (out && out.undo) showUndo(slug, out.undo); else location.href = '/my'; })
        .catch(function (err) { t.disabled = false; alert(err.message); });
    }
  });

  // ── Forum images: the shared picker, one request per image before the form ──
  // The page loads ov-upload.js first. Each image goes to POST /api/v1/spaces/:space/attachments (Media,
  // owned by the writer, metadata stripped by the server); the form then names the returned med_ ids, so
  // the post itself is a plain urlencoded form and the old inline multipart upload is gone.
  function uploadImage(space, file, opts) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/v1/spaces/' + encodeURIComponent(space) + '/attachments');
      xhr.withCredentials = true;
      xhr.upload.onprogress = function (e) { if (e.lengthComputable && opts.onProgress) opts.onProgress({ uploadedBytes: e.loaded }); };
      xhr.onload = function () {
        var body = null; try { body = JSON.parse(xhr.responseText || 'null'); } catch (e) { body = null; }
        if (xhr.status >= 200 && xhr.status < 300 && body && body.attachment) { resolve(body); return; }
        var err = new Error((body && (body.detail || body.error)) || ('The image could not be uploaded (' + xhr.status + ').'));
        err.status = xhr.status; reject(err);
      };
      xhr.onerror = function () { reject(new Error('The connection dropped. Try that image again.')); };
      if (opts.signal) opts.signal.addEventListener('abort', function () { xhr.abort(); reject(new Error('Upload cancelled.')); }, { once: true });
      var fd = new FormData(); fd.append('file', file, file.name); xhr.send(fd);
    });
  }
  function attachmentUploads(signal) {
    $$('[data-attachment-upload]').forEach(function (root) {
      if (root.getAttribute('data-ready') || !window.OVUpload) return;
      var form = root.closest('form');
      if (!form) return;
      root.setAttribute('data-ready', '1');
      var status = form.querySelector('[data-attachment-status]');
      var space = root.getAttribute('data-space');
      var done = new Map();
      function say(text) { if (status) status.textContent = text; }
      var queue = window.OVUpload.queue(root, {
        label: 'Choose images', accept: 'image/png,image/jpeg,image/gif,image/webp', multiple: true, concurrency: 2,
        upload: function (file, opts) { return uploadImage(space, file, opts); },
        onDone: function (file, out) {
          if (out && out.attachment && out.attachment.media_id) done.set(file, out.attachment.media_id);
          say(done.size + (done.size === 1 ? ' image ready.' : ' images ready.'));
        }
      });
      form.addEventListener('submit', function (e) {
        var busy = queue.items.some(function (i) { return i.state === 'waiting' || i.state === 'sending'; });
        var failed = queue.items.some(function (i) { return i.state === 'failed'; });
        if (busy || failed) { e.preventDefault(); say(busy ? 'Wait for the images to finish uploading.' : 'Retry or remove the image that failed.'); return; }
        form.querySelectorAll('input[data-attachment-id]').forEach(function (n) { n.remove(); });
        // Images a refused post kept (ticked boxes the server drew) count toward the 4 with the new ones. Over 4, the
        // post waits for the person to choose (untick a kept one or remove a new one); none is dropped unseen.
        var kept = form.querySelectorAll('input[data-attachment-kept]:checked').length;
        var ready = queue.items.filter(function (i) { return i.state === 'done' && done.get(i.file); });
        if (kept + ready.length > 4) {
          e.preventDefault();
          say('Up to 4 images go with a post; this one has ' + (kept + ready.length) + '. ' + (kept ? 'Untick a kept image or remove a new one.' : 'Remove one.'));
          return;
        }
        ready.forEach(function (i) {
          var input = document.createElement('input'); input.type = 'hidden'; input.name = 'attachments';
          input.value = done.get(i.file); input.setAttribute('data-attachment-id', ''); form.appendChild(input);
        });
      }, { signal: signal, capture: true });
      say('Up to 4 images. Each is uploaded before you post.');
    });
  }

  // ── Per-page wiring ─────────────────────────────────────────
  // Runs once on load and again after openvibe-shared/boost swaps <main> (it fires ov:boost:load on
  // document), so the widgets of the page that just arrived are wired too. Each run replaces the
  // previous run's listeners (AbortController) and closes the previous event stream.
  var wired = null;
  function wirePage() {
    if (wired) wired.abort();
    wired = new AbortController();
    var signal = wired.signal;
    attachmentUploads(signal);

    var shot = $('.shot.nsfw');
    if (shot) shot.addEventListener('click', function (e) { if (!shot.classList.contains('revealed')) { e.preventDefault(); shot.classList.add('revealed'); } }, { signal });
    var codeWrap = $('[data-code]');
    // A Markdown paste shows its document; its source (inside "Markdown source") already wraps.
    if (codeWrap && !codeWrap.closest('.paste-source')) {
      var wrapBtn = document.createElement('button'); wrapBtn.type = 'button'; wrapBtn.className = 'btn btn-sm'; wrapBtn.innerHTML = '<i class="ovg-fill" data-ov-icon="align-left" aria-hidden="true"></i> Wrap';
      wrapBtn.addEventListener('click', function () { codeWrap.classList.toggle('wrap'); }, { signal });
      var actions = $('.actions'); if (actions) actions.appendChild(wrapBtn);
    }

    // ── Browse: filters + pagination without a full reload ──────
    var browseForm = $('form[data-browse]');
    if (browseForm && window.fetch && history.pushState) {
      var results = $('[data-results]');
      // Only the last list asked for is shown: a slower answer to an earlier change neither replaces it nor moves the address.
      var asked = 0;
      function load(url, push) {
        var turn = ++asked;
        results.classList.add('loading');
        fetch(url, { headers: { Accept: 'text/html' }, credentials: 'same-origin' }).then(function (r) { return r.text(); }).then(function (html) {
          if (turn !== asked) return;
          var doc = new DOMParser().parseFromString(html, 'text/html');
          var next = doc.querySelector('[data-results]');
          if (next) results.innerHTML = next.innerHTML;
          var head = doc.querySelector('.page-head'); var mine = $('.page-head'); if (head && mine) mine.innerHTML = head.innerHTML;
          document.title = doc.title;
          if (push) history.pushState({ browse: url }, '', url);
          results.classList.remove('loading');
        }).catch(function () { if (turn === asked) location.href = url; });
      }
      // The filters apply as they change (no Apply), the sheet stays open until it is closed, and the address is the
      // state: the Filters button's count, Clear and the controls follow it, on Back too.
      var DEFAULTS = { q: '', from: 'people', type: 'pastes', sort: 'new', lang: '' };
      var sheet = $('#pastes-filters'), openBtn = $('.filters-open', browseForm), clear = $('.filters-clear', browseForm);
      browseForm.setAttribute('data-live', '');
      var field = function (k) { return browseForm.elements[k]; };
      var said = function () {
        var set = ['from', 'type', 'sort', 'lang'].filter(function (k) { return field(k) && field(k).value !== DEFAULTS[k]; }).length;
        if (openBtn) { openBtn.setAttribute('data-badge', set ? String(set) : ''); openBtn.setAttribute('aria-label', set ? 'Filters, ' + set + ' set' : 'Filters'); }
        if (clear) clear.hidden = !set && !(field('q') && field('q').value);
      };
      // An address is read as the server reads it (server/pastes/catalog.js normalizeBrowseQuery): no type is Pastes, but
      // All from streams and Images with the language "image" (which then lists every language).
      var defaultType = function (from, lang) { return lang === 'image' ? 'images' : from === 'streams' ? 'all' : 'pastes'; };
      var resolve = function (qs) {
        var from = ['people', 'streams', 'all'].indexOf(qs.get('from')) >= 0 ? qs.get('from') : 'people';
        var lang = String(qs.get('lang') || '').trim().toLowerCase().replace(/[^a-z0-9+#.-]/g, '').slice(0, 32);
        var type = ['all', 'pastes', 'images'].indexOf(qs.get('type')) >= 0 ? qs.get('type') : defaultType(from, lang);
        return { q: String(qs.get('q') || '').trim(), from: from, type: type, sort: qs.get('sort') === 'views' ? 'views' : 'new', lang: type === 'images' && lang === 'image' ? '' : lang };
      };
      var last;
      var show = function (state, keys) {
        last = state;
        keys.forEach(function (k) { var el = field(k); if (!el) return; el.value = state[k]; if (el.value !== state[k]) el.value = DEFAULTS[k]; });
        said();
      };
      var fromAddress = function (search) { show(resolve(new URLSearchParams(search)), Object.keys(DEFAULTS)); };
      var apply = function () { if (browseForm.requestSubmit) browseForm.requestSubmit(); else browseForm.dispatchEvent(new Event('submit', { cancelable: true })); };
      // The address keeps a type unless it is the one the server would take without it (catalog.js defaultType).
      browseForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var qs = new URLSearchParams(new FormData(browseForm)), state = resolve(qs);
        Object.keys(DEFAULTS).forEach(function (k) { if (qs.has(k)) qs.set(k, state[k]); });
        Object.keys(DEFAULTS).forEach(function (k) { if (k === 'type' ? state.type === defaultType(state.from, state.lang) : !qs.get(k) || qs.get(k) === DEFAULTS[k]) qs.delete(k); });
        show(state, ['from', 'type', 'sort', 'lang']);
        var s = qs.toString(); load('/pastes' + (s ? '?' + s : ''), true);
      }, { signal });
      // Show at its default follows From and Language to theirs (People: Pastes, Streams: All, Image: Images), as the
      // server's own default does; a Show someone chose stays.
      $$('select', browseForm).forEach(function (sel) {
        sel.addEventListener('change', function () {
          var type = field('type');
          if ((sel.name === 'from' || sel.name === 'lang') && type && field('from') && field('lang') && type.value === defaultType(last.from, last.lang)) type.value = defaultType(field('from').value, field('lang').value);
          apply();
        }, { signal });
      });
      if (clear) clear.addEventListener('click', function (e) { e.preventDefault(); fromAddress(''); apply(); }, { signal });
      // A tap on a filter's name opens its list, as a tap on its value does.
      $$('.pick', browseForm).forEach(function (p) { p.addEventListener('click', function (e) { var b = p.querySelector('.ov-sel'); if (b && !(e.target.closest && e.target.closest('.ov-sel'))) { e.preventDefault(); b.click(); } }, { signal }); });
      // Grown past a phone, the filters stand in the row again: an open sheet closes.
      if (sheet && window.matchMedia) { var wide = window.matchMedia('(min-width: 641px)'); if (wide.addEventListener) wide.addEventListener('change', function () { if (wide.matches && sheet.open) sheet.close(); }, { signal }); }
      show(resolve(new URLSearchParams(new FormData(browseForm))), []);
      results.addEventListener('click', function (e) { var a = e.target.closest ? e.target.closest('.pager a') : null; if (!a) return; e.preventDefault(); load(a.getAttribute('href'), true); window.scrollTo({ top: results.offsetTop - 80, behavior: 'smooth' }); }, { signal });
      window.addEventListener('popstate', function (e) { if (location.pathname !== '/pastes') return; fromAddress(location.search); load(e.state && e.state.browse ? e.state.browse : location.pathname + location.search, false); }, { signal });
    }

    // ── New paste: tabs + API submit (text → JSON, screenshot → multipart) ──
    var form = $('form[data-new-paste]');
    if (form && window.fetch && window.FormData) {
      var status = $('[data-status]', form);
      var tabs = $$('.tab', form); var mode = 'text';
      // Which draft is on the form: it moves on whenever the mode, the text or the picture changes, so a "You already
      // pasted this" notice (and its Create another) only ever speaks for the draft that was sent, never for a new one.
      var draft = 0;
      var again = null;
      function draftChanged() {
        draft++; again = null;
        var notice = $('[data-dup-notice]', form); if (notice) notice.remove();
      }
      tabs.forEach(function (t) { t.hidden = false; });
      var lockSection = $('[data-lock-it]', form);
      var visField = $('[data-vis-field]', form);
      var visibilityInputs = $$('input[name="visibility"]', form);
      var audienceLine = $('[data-lock-audience]', form);
      var audienceText = $('[data-lock-audience-text]', form);
      var shotRoot = $('[data-screenshot-upload]', form);
      var shotStatus = $('[data-screenshot-status]', form);
      var shotProgress = $('[data-screenshot-progress]', form);
      var shotFile = null;
      var shotRow = null;
      var shotDuplicate = null;
      var shotKeepBoth = false;
      var shotChecking = false;
      // Which picture is chosen: it moves on only when one is picked or the chosen one is removed (never on a tab change or
      // a text edit, which leave the same picture on the form), so a duplicate check speaks for its own picture only.
      var shotPick = 0;
      var shotMeter = shotProgress && window.OVUpload ? window.OVUpload.progress(shotProgress) : null;
      var shotPicker = shotRoot && window.OVUpload ? window.OVUpload.picker(shotRoot, {
        label: 'Choose an image', accept: 'image/png,image/jpeg,image/webp,image/gif',
        onFile: function (f, row) {
          shotFile = f; shotRow = row; shotPick++; draftChanged();
          shotDuplicate = null; shotKeepBoth = false; shotChecking = false;
          if (shotProgress) shotProgress.hidden = true;
          if (!form.elements.title.value) form.elements.title.value = f.name.replace(/\.[^.]+$/, '');
          setMode('image');
          if (window.OVUpload && form.getAttribute('data-subject')) {
            shotChecking = true;
            // The check is for this picture only: a late answer (or Upload again in its row) for a picture picked before
            // this one must not mark the one chosen now, while the same picture, still chosen after a tab change, keeps it.
            var checkedPick = shotPick;
            window.OVUpload.preflight(f, function (_file, hash) {
            return api('/api/pastes/duplicates?sha256=' + encodeURIComponent(hash)).then(function (out) { return out && out.duplicate ? out : null; });
          }, row, {
            onDuplicate: function (out) { if (checkedPick !== shotPick) return; shotDuplicate = out; sayShot('You already uploaded this image. Choose an option in its row.'); },
            onUse: function (existing) { location.href = existing.address || existing.url; },
            onAgain: function () { if (checkedPick !== shotPick) return; shotKeepBoth = true; shotDuplicate = null; sayShot('Uploading another copy.'); }
            }).catch(function () { /* The server still checks uploads even if this read is unavailable. */ }).finally(function () { if (checkedPick === shotPick) shotChecking = false; });
          }
        },
        onRemove: function (f) { if (f !== shotFile) return; shotPick++; draftChanged(); shotFile = null; shotDuplicate = null; shotKeepBoth = false; shotChecking = false; }
      }) : null;
      function sayShot(text, bad) { if (!shotStatus) return; shotStatus.textContent = text || ''; shotStatus.className = 'form-status' + (bad ? ' error' : ''); }
      var LOCK_AUDIENCE = { people: 'For the people on the list', password: 'Anyone with the password', link: 'Anyone with the link' };
      var syncLock = null;
      var lockOn = function () { return !!(form.elements.lock_it && form.elements.lock_it.checked); };
      function setMode(m) {
        if (m !== mode) draftChanged();
        mode = m;
        tabs.forEach(function (t) { var on = t.getAttribute('data-tab') === m; t.classList.toggle('active', on); t.setAttribute('aria-selected', on ? 'true' : 'false'); });
        $$('[data-pane]', form).forEach(function (p) { p.hidden = p.getAttribute('data-pane') !== m; });
        var content = form.elements.content, lang = form.elements.language;
        if (content) content.required = m === 'text';
        if (lang) lang.closest('.field').style.display = m === 'image' ? 'none' : '';
        // A screenshot stays on the proxy: locking is offered for text only.
        if (lockSection) lockSection.hidden = m !== 'text';
        if (syncLock) syncLock();
      }
      // Lock it (Locker): revealed here, never without JavaScript, because the sealing happens in this browser.
      if (lockSection) {
        lockSection.hidden = false;
        var lockBody = $('[data-lock-body]', form);
        var burnNote = $('[data-lock-burn-note]', form);
        var burnBeforeLock = false;
        syncLock = function () {
          var on = lockOn() && mode === 'text';
          if (lockBody) lockBody.hidden = !on;
          // The audience is the lock's (Specific people, or the link), so the column is replaced by one read-only line
          // naming it, and comes back when Lock it is off.
          var kind = (form.querySelector('input[name="lock_kind"]:checked') || {}).value || 'people';
          visibilityInputs.forEach(function (i) { i.disabled = on; });
          if (visField) visField.hidden = on;
          // A locked paste is kept until its owner deletes it (the server refuses one that burns), so Burn after reading
          // is turned off and greyed out while Lock it is on, with a line saying so, and comes back as it was after.
          var burn = form.elements.burn_after_read;
          if (burn && on && !burn.disabled) { burnBeforeLock = burn.checked; burn.checked = false; burn.disabled = true; }
          else if (burn && !on && burn.disabled) { burn.disabled = false; burn.checked = burnBeforeLock; }
          if (burnNote) burnNote.hidden = !on;
          if (audienceLine) audienceLine.hidden = !on;
          if (audienceText) audienceText.textContent = LOCK_AUDIENCE[kind] || kind;
          if (!on) return;
          $$('[data-lock-for]', form).forEach(function (d) { d.hidden = d.getAttribute('data-lock-for') !== kind; });
        };
        form.elements.lock_it.addEventListener('change', function () { draftChanged(); syncLock(); });
        $$('input[name="lock_kind"]', form).forEach(function (r) { r.addEventListener('change', syncLock); });
        syncLock();
      }
      tabs.forEach(function (t) { t.addEventListener('click', function () { setMode(t.getAttribute('data-tab')); if (t.getAttribute('data-tab') === 'text') growBox(); }, { signal }); });

      // ── The code box: line numbers, a box that grows from 12 lines, the language chip, and a dropped file ──
      var codebox = $('[data-codebox]', form);
      var contentBox = form.elements.content;
      var gutterBox = $('[data-gutter]', form);
      var langSelect = $('[data-lang-select]', form);
      var langChip = $('[data-lang-chip]', form);
      var fileInput = $('[data-code-file-input]', form);
      var minBox = 0;
      function paintGutter() {
        if (!contentBox || !gutterBox) return;
        var n = Math.max(12, contentBox.value.split('\n').length);
        var out = '';
        for (var i = 1; i <= n; i++) out += i + (i === n ? '' : '\n');
        gutterBox.textContent = out;
        if (gutterBox.parentNode) gutterBox.parentNode.scrollTop = contentBox.scrollTop;
      }
      function growBox() {
        if (!contentBox) return;
        var cs = window.getComputedStyle(contentBox);
        if (!minBox) minBox = contentBox.offsetHeight || (12 * parseFloat(cs.lineHeight) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom));
        contentBox.style.height = 'auto';
        var max = Math.round(window.innerHeight * 0.68);
        contentBox.style.height = Math.max(minBox, Math.min(contentBox.scrollHeight, max)) + 'px';
        paintGutter();
      }
      function readText(f) {
        var r = new FileReader();
        r.onload = function () {
          contentBox.value = String(r.result || '');
          draftChanged();
          if (!form.elements.title.value.trim()) form.elements.title.value = f.name.replace(/\.[^.]+$/, '');
          setMode('text');
          growBox();
          contentBox.focus();
        };
        r.readAsText(f);
      }
      function fillFile(f) {
        if (!f) return;
        if (/^image\//.test(f.type)) { takeFile(f); return; }
        if (/^text\//.test(f.type) || /\.(txt|log|md|markdown|json|jsonc|js|mjs|cjs|ts|tsx|jsx|py|sh|bash|zsh|yml|yaml|toml|ini|sql|css|scss|html?|xml|diff|patch|go|rs|php|rb|java|kt|swift|c|cpp|cs|lua|pl|r|conf|nginx)$/i.test(f.name)) readText(f);
      }
      if (contentBox) contentBox.addEventListener('input', draftChanged, { signal });
      if (contentBox && gutterBox) {
        growBox();
        contentBox.addEventListener('input', growBox, { signal });
        contentBox.addEventListener('scroll', function () { if (gutterBox.parentNode) gutterBox.parentNode.scrollTop = contentBox.scrollTop; }, { signal });
        window.addEventListener('resize', growBox, { signal });
      }
      if (langSelect && langChip) {
        var sayLang = function () { var o = langSelect.options[langSelect.selectedIndex]; langChip.textContent = o ? o.text : 'Auto-detect'; };
        langSelect.addEventListener('change', sayLang, { signal }); sayLang();
      }
      if (fileInput) {
        fileInput.addEventListener('change', function () { fillFile(fileInput.files && fileInput.files[0]); fileInput.value = ''; }, { signal });
        var pickFile = $('[data-code-file]', form);
        if (pickFile) pickFile.addEventListener('click', function () { fileInput.click(); }, { signal });
      }
      if (codebox) {
        ['dragenter', 'dragover'].forEach(function (ev) { codebox.addEventListener(ev, function (e) { e.preventDefault(); codebox.classList.add('is-drop'); }, { signal }); });
        codebox.addEventListener('dragleave', function () { codebox.classList.remove('is-drop'); }, { signal });
        codebox.addEventListener('drop', function (e) {
          codebox.classList.remove('is-drop');
          if (!e.dataTransfer || !e.dataTransfer.files[0]) return;
          e.preventDefault(); e.stopPropagation();
          fillFile(e.dataTransfer.files[0]);
        }, { signal });
      }
      setMode('text');
      // Dropping or pasting an image anywhere on the form switches to the screenshot mode.
      function takeFile(f) { if (!f || !/^image\//.test(f.type)) return; setMode('image'); if (shotPicker) shotPicker.add([f]); }
      form.addEventListener('dragover', function (e) { e.preventDefault(); }, { signal });
      form.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files[0]) { e.preventDefault(); takeFile(e.dataTransfer.files[0]); } }, { signal });
      document.addEventListener('paste', function (e) { var items = e.clipboardData && e.clipboardData.items; if (!items) return; for (var i = 0; i < items.length; i++) { if (items[i].kind === 'file') { takeFile(items[i].getAsFile()); e.preventDefault(); return; } } }, { signal });

      // The Locker, loaded only when a locked paste is actually being made.
      function loadLocker() {
        return new Promise(function (resolve, reject) {
          if (window.OVLocker) return resolve(window.OVLocker);
          window.OpenVibeLockerConfig = { network: form.getAttribute('data-lock-network') || 'https://openvibe.network' };
          var s = document.createElement('script');
          s.src = '/shared/ov-locker.js';
          s.onload = function () { window.OVLocker ? resolve(window.OVLocker) : reject(new Error('The Locker could not start.')); };
          s.onerror = function () { reject(new Error('The Locker could not load. Check your connection and try again.')); };
          document.head.appendChild(s);
        });
      }
      function b64(u8) { var s = ''; for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); }

      /** The screenshot goes to Community as one multipart request (it stores it in Media as the person's picture). */
      function uploadScreenshot(fd) {
        return new Promise(function (resolve, reject) {
          var xhr = new XMLHttpRequest();
          xhr.open('POST', '/api/pastes/screenshot');
          xhr.withCredentials = true;
          xhr.upload.onprogress = function (e) { if (e.lengthComputable && shotMeter) shotMeter.update({ state: 'sending', done: e.loaded, total: e.total }); };
          xhr.onload = function () {
            var body = null; try { body = JSON.parse(xhr.responseText || 'null'); } catch (_) { body = null; }
            if (xhr.status >= 200 && xhr.status < 300) { if (shotMeter) shotMeter.update({ state: 'done', done: shotFile ? shotFile.size : 0, total: shotFile ? shotFile.size : 0 }); resolve(body || {}); return; }
            var err = new Error((body && (body.detail || body.error)) || ('The image could not be uploaded (' + xhr.status + ').'));
            err.status = xhr.status; err.data = body; reject(err);
          };
          xhr.onerror = function () { reject(new Error('The connection dropped. Try the image again.')); };
          xhr.send(fd);
        });
      }

      /**
       * A locked paste: the plaintext never leaves this page. The document is sealed here, the envelope is what goes
       * up, and a people lock names who it is wrapped for (their public keys, each checked before anything is sent).
       */
      async function submitLocked(el) {
        var content = String(el.content.value || '');
        if (!content.trim()) throw new Error('Paste something first — the content is empty.');
        var kind = (form.querySelector('input[name="lock_kind"]:checked') || {}).value || 'people';
        var L = await loadLocker();
        await L.ensure();
        var pub = await L.publicKeys();
        var doc = JSON.stringify({ v: 1, type: 'paste', title: String(el.title.value || ''), content: content, language: String(el.language.value || 'auto') });
        var body = {
          locked: true, title: String(el.title.value || ''), show_title: !!(el.show_title && el.show_title.checked),
          is_nsfw: !!el.is_nsfw.checked,
        };
        // Sent as it stands, so a burn that is somehow still on is refused out loud, never dropped.
        if (el.burn_after_read && el.burn_after_read.checked) body.burn_after_read = true;
        var sealed;
        if (kind === 'people') {
          var names = String(el.lock_people.value || '').split(/[\s,;]+/).map(function (n) { return n.trim().replace(/^@+/, ''); }).filter(Boolean);
          if (!names.length) throw new Error('Name at least one person to lock it for.');
          var me = { type: 'user', id: form.getAttribute('data-subject') };
          if (!me.id) throw new Error('Sign in again to lock a paste.');
          var keys = [{ subject: me, publicKey: pub.ecdh }];
          var people = [];
          for (var i = 0; i < names.length; i++) {
            status.textContent = 'Checking @' + names[i] + '…';
            var found = await api('/api/v1/share/people?name=' + encodeURIComponent(names[i]));
            if (!found.person) throw new Error('No OpenVibe account is called @' + names[i] + '.');
            var k = await L.keys(found.person.subject);
            if (!k) throw new Error('@' + names[i] + ' has no locker yet: they make one the first time they open a locked item.');
            keys.push({ subject: found.person.subject, publicKey: k.ecdh_public || k.ecdh });
            people.push({ name: names[i], role: 'viewer', subject: found.person.subject });
          }
          status.textContent = 'Sealing on your device…';
          sealed = await L.seal(doc, { lock: 'people', keys: keys });
          var slots = (sealed.header.slots && sealed.header.slots.people) || [];
          body.members = people.map(function (p) {
            var slot = null;
            for (var j = 0; j < slots.length; j++) if (slots[j].subject.id === p.subject.id && slots[j].subject.type === p.subject.type) slot = slots[j];
            return slot ? { name: p.name, role: p.role, key_slot: slot } : null;
          });
          if (body.members.some(function (m) { return !m; })) throw new Error('A key is missing; try again.');
          body.audience = 'people';
        } else if (kind === 'password') {
          var password = String(el.lock_password.value || '');
          if (password.length < 12) throw new Error('Make the password longer: 12 characters or more, or a few words.');
          status.textContent = 'Sealing on your device…';
          sealed = await L.seal(doc, { lock: 'password', password: password });
          body.audience = 'link';
        } else {
          status.textContent = 'Sealing on your device…';
          sealed = await L.seal(doc, { lock: 'link' });
          body.audience = 'link';
        }
        body.envelope = b64(sealed.bytes);
        var out = await api('/api/pastes', { method: 'POST', json: body });
        var href = out && (out.url || (out.paste && out.paste.url));
        var slug = out && (out.slug || (out.paste && out.paste.slug));
        if (!href && !slug) throw new Error('No paste came back');
        status.textContent = 'Done — opening your paste…';
        location.href = (href || '/p/' + encodeURIComponent(slug)) + (sealed.linkKey ? '#k=' + sealed.linkKey : '');
      }

      // The same text (or picture) sent again comes back as the paste already there, made with its own settings: say so
      // and let the person open it or make another with this form's settings, never open it as if it were this one.
      // The notice is bound to the draft that was sent (its mode and its draft number); a change to the draft removes it.
      function sayDuplicate(out, sentMode, sentDraft) {
        var old = $('[data-dup-notice]', form); if (old) old.remove();
        var box = document.createElement('div');
        box.className = 'ov-upload__duplicate-actions'; box.setAttribute('role', 'status'); box.setAttribute('data-dup-notice', '');
        box.setAttribute('data-dup-for', sentMode);
        var line = document.createElement('p'); line.className = 'ov-upload__duplicate-note';
        line.textContent = sentMode === 'image' ? 'You already uploaded this image.' : 'You already pasted this.';
        var open = document.createElement('a');
        open.className = 'ovk-btn ovk-btn--quiet'; open.textContent = 'Open it';
        open.href = (out && (out.url || (out.paste && out.paste.url))) || '/p/' + encodeURIComponent(out.slug || (out.paste && out.paste.slug) || '');
        var another = document.createElement('button');
        another.type = 'button'; another.className = 'ovk-btn ovk-btn--primary'; another.textContent = 'Create another';
        another.addEventListener('click', function () {
          box.remove();
          if (draft !== sentDraft || mode !== sentMode) return;
          again = { mode: sentMode, draft: sentDraft };
          if (form.requestSubmit) form.requestSubmit(); else form.dispatchEvent(new Event('submit', { cancelable: true }));
        });
        box.appendChild(line); box.appendChild(open); box.appendChild(another);
        form.insertBefore(box, form.firstChild);
        status.className = 'form-status'; status.textContent = line.textContent;
        box.scrollIntoView({ block: 'center', behavior: 'smooth' });
        open.focus({ preventScroll: true });
      }

      form.addEventListener('submit', function (e) {
        e.preventDefault();
        // Create another, from this script's notice or the page's own (the form posted without a script, which sends
        // keep_both by its button), counts only for the draft it was shown for: the notice is gone once the draft changes.
        var sentMode = mode, sentDraft = draft;
        var keep = !!(again && again.mode === mode && again.draft === draft);
        again = null;
        var notice = $('[data-dup-notice]', form);
        if (e.submitter && e.submitter.name === 'keep_both' && notice && notice.contains(e.submitter) && (notice.getAttribute('data-dup-for') || 'text') === mode) keep = true;
        if (notice) notice.remove();
        if (keep && mode === 'image') shotKeepBoth = true;
        var btn = $('button[type="submit"]', form); btn.disabled = true; status.className = 'form-status';
        var el = form.elements; var p;
        if (lockOn() && mode === 'text') {
          status.textContent = 'Preparing your locker…';
          submitLocked(el).catch(function (err) {
            btn.disabled = false; status.className = 'form-status error';
            status.textContent = err.status === 429 && err.data && err.data.cooldown ? 'Slow down — try again in ' + err.data.cooldown + 's.' : err.message;
          });
          return;
        }
        var common = { title: el.title.value, visibility: el.visibility.value, burn_after_read: el.burn_after_read.checked, is_nsfw: el.is_nsfw.checked };
        if (mode === 'image') {
          if (!shotFile) { btn.disabled = false; sayShot('Choose an image first.', true); return; }
          // UI note #649 (Codex, 12-12: Create left the form in place with nothing said where they looked): a check still
          // running never holds Create back (the server checks uploads too), and a duplicate says so by the button as well
          // as in its row, which comes into view.
          if (shotDuplicate && !shotKeepBoth) {
            btn.disabled = false;
            var dupMsg = 'You already uploaded this image: choose Open it, Use that one, or Upload again above.';
            sayShot(dupMsg, true); status.className = 'form-status error'; status.textContent = dupMsg;
            // The picker retains earlier rows; focus only the row of the image being created.
            var dupRow = shotRow && shotRoot.contains(shotRow) && shotRow.querySelector('.ov-upload__duplicate-actions');
            if (dupRow) { dupRow.scrollIntoView({ block: 'center', behavior: 'smooth' }); var first = dupRow.querySelector('a, button'); if (first) first.focus({ preventScroll: true }); }
            return;
          }
          sayShot('Uploading your image…');
          status.className = 'form-status'; status.textContent = 'Uploading your image…';
          if (shotProgress) shotProgress.hidden = false;
          if (shotMeter) shotMeter.update({ state: 'sending', done: 0, total: shotFile.size });
          var fd = new FormData();
          fd.append('screenshot', shotFile);
          fd.append('title', common.title || 'Screenshot'); fd.append('description', el.description.value); fd.append('visibility', common.visibility);
          if (shotKeepBoth) fd.append('keep_both', '1');
          if (common.burn_after_read) fd.append('burn_after_read', '1');
          if (common.is_nsfw) fd.append('is_nsfw', '1');
          p = uploadScreenshot(fd);
        } else {
          status.textContent = 'Creating…';
          var text = Object.assign({ content: el.content.value, language: el.language.value }, common);
          if (keep) text.keep_both = true;
          p = api('/api/pastes', { method: 'POST', json: text });
        }
        p.then(function (out) {
          if (out && out.duplicate) {
            btn.disabled = false;
            if (sentMode === 'image') { if (shotProgress) shotProgress.hidden = true; sayShot(''); }
            // The draft changed while the answer was on its way: the notice would speak for the wrong one, so none.
            if (sentDraft !== draft) { status.className = 'form-status'; status.textContent = ''; return; }
            sayDuplicate(out, sentMode, sentDraft);
            return;
          }
          var href = out && (out.url || (out.paste && out.paste.url));
          var slug = out && (out.slug || (out.paste && out.paste.slug));
          if (!href && !slug) throw new Error('No paste came back');
          status.textContent = 'Done — opening your paste…';
          location.href = href || '/p/' + encodeURIComponent(slug);
        }).catch(function (err) {
          btn.disabled = false;
          var message = err.status === 429 && err.data && err.data.cooldown ? 'Slow down — try again in ' + err.data.cooldown + 's.' : err.message;
          if (sentMode === 'image') { if (shotMeter) shotMeter.update({ state: 'failed', message: message }); sayShot(message, true); }
          else { status.className = 'form-status error'; status.textContent = message; }
        });
      }, { signal });
    }
  }
  // ── What people wear ───────────────────────────────────────
  // Names marked data-ov-subject wear their owner's name effect (openvibe-shared items.js, OpenVibe.Inventory; plan
  // T21). The script and its stylesheet load only on a page that shows someone, then every page move decorates again.
  function wearItems() {
    var meta = document.querySelector('meta[name="ov-items"]');
    if (!meta || !document.querySelector('[data-ov-subject], [data-ov-user]')) return;
    if (window.OpenVibeItems) { window.OpenVibeItems.decorate(document); return; }
    if (document.getElementById('ov-items-js')) return;
    var urls = (meta.getAttribute('content') || '').split(' ');
    if (urls.length !== 2) return;
    var css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = urls[1];
    document.head.appendChild(css);
    var s = document.createElement('script');
    s.id = 'ov-items-js';
    s.src = urls[0];
    s.onload = function () { if (window.OpenVibeItems) window.OpenVibeItems.decorate(document); };
    document.head.appendChild(s);
  }

  // ── The kit's behaviour ────────────────────────────────────
  // A page with the kit's rails, card menus or copy buttons (openvibe-shared kit.js markup, the home) gets kit-web.js;
  // it enhances what is there and, after that, every boosted page swap by itself.
  function kitWeb() {
    var meta = document.querySelector('meta[name="ov-kit"]');
    if (!meta || window.OpenVibeKitWeb || document.getElementById('ov-kit-js')) return;
    if (!document.querySelector('.ovk-rail, .ovk-more, [data-ovk-copy], [data-ovk-sheet]')) return;
    var s = document.createElement('script');
    s.id = 'ov-kit-js';
    s.src = meta.getAttribute('content');
    document.head.appendChild(s);
  }

  wirePage();
  wearItems();
  kitWeb();
  document.addEventListener('ov:boost:load', function () { wirePage(); wearItems(); kitWeb(); });
})();
