# Changelog

## Unreleased

- "Use my public posts for AI training" counts the author of a copy on the original thread too (still off: `COMMUNITY_AI_TRAINING`). The original's thread JSON lists its copies in `crosspost.to` with their titles, but `voicesOn` counted only the authors it copied, so a crossposter who said no still had their copy's title shipped on the original's JSON and page with no `noai, noimageai`. Now voicesOn counts the authors of exactly the copies the answer lists, read in the same query as their titles and kept with them (never sent), so that no reaches the original's page and JSON as it already reached a copy's, also when the copier deletes their copy while the original is being read: that answer still lists the copy's title and still says noai; the next one lists no copy and carries no restriction from it. Test: `test/crosspost-copy-title-training.test.js`.
- An 18+ paste never counts toward an alike mark. It still stands as its own card on /pastes, but it is never grouped and never makes a feed-safe paste look like one of a group: 18+ pastes are no entry in the activity feed, so counting one marked a feed-safe paste with a group partly made of pastes the feed never shows (two feed-safe codes beside one 18+ code stood as one of three). Excluded in `alike.groups()`, the one place every list (the /pastes JSON, the folded pages and home rail, and the feed's `alike`) works its groups out from, so the feed and /pastes keep the same count and key. Test: `test/activity-alike.test.js` (activity-alike-nsfw).
- A reply on Around OpenVibe follows its feed item everywhere its post id reaches, as its thread already did. Once Network no longer lists the item as public, or cannot be asked, `?quote=<post id>` on any other thread leaves the reply box empty, and rating it (`POST /api/v1/posts/:id/reactions` and the page's form), its history (`GET /api/v1/posts/:id/versions`), editing and deleting it answer 404 `post.not_found`, the same as for a video, clip or picture that is not public. One exception, as on the comment side: the author of a reply on an achievement's thread still edits and deletes their own reply through `PUT`/`DELETE /api/v1/posts/:id` while the achievement is withdrawn or Network cannot be asked (announcing nothing), unless its discussion is hidden; their history read, anyone else's edit, delete or rating still answer 404. The comment threads opened on a post follow it too (as do a post in a hidden video, clip or picture thread): `POST /api/v1/comments/threads/resolve` with `{ service: 'community', type: 'post' }` answers 404 `ref.not_found` for it, and a comment in a thread opened on it earlier is recorded but no longer announced as a public `community.comment.created` (nor while Network or Live cannot be asked; a comment on a post is announced only when the caller checked the post). Before, a signed-in person who knew the post id could quote its words into a public thread, and open and comment on a thread about it, announced publicly. Tests: `test/around-post-gate.test.js`, `test/achievement-shared-discussion.test.js`.
- "Use my public posts for AI training" counts the words a crosspost copies (still off: `COMMUNITY_AI_TRAINING`). A crosspost repeats the original thread's title and quotes its opening under the crossposter's name, so with the switch on the original's author (and, for a crosspost of a crosspost, every author down the chain, deleted originals included) now counts on the crosspost's page, its JSON, its feed and the forum feeds, and a crosspost of someone who said no is left out of /llms-full.txt. A chain too long to read is a no for that crosspost alone: it is left out of /llms-full.txt, which still answers with the rest. The answers are read after everything else: /llms-full.txt asks Network once, for the thread and paste authors together, after the pastes are read, and a thread page reads it before its achievement check, which stays the page's last lookup (an achievement withdrawn while the answers are read still withholds the page, 404, or 503 when Network cannot say), then applies a newer no that came in during the check before rendering, so a no given meanwhile is the one used. Before, their words went out there with no noai and into the dataset. Tests: `test/ai-training-feeds.test.js`, `test/achievement-shared-discussion.test.js`.
- "Use my public posts for AI training" reaches the thread JSON and the feeds (still off: `COMMUNITY_AI_TRAINING`). With the switch on, `GET /api/v1/spaces/:space/threads/:slug` sends `X-Robots-Tag: noai, noimageai` when anyone whose words are in that answer said no, as the thread page does. The same goes for /forum/feed.xml and /forum/:space/feed.xml (whose threads are in them), a thread's feed.xml (its title and posts), and /feed.xml, /feed.atom and /feed.json (whose pastes are in them). The answer is read right before sending, and Network not answering is a no. A paste feed's ETag changes with the answer, so a cache cannot keep the old header by a 304. Nothing else in the answers changes. Test: `test/ai-training-feeds.test.js`.

- The comments under a card on /pulse and the front page's Pulse glimpse open in place again. The shared feed asks its card actions under this site's `/api/v1`, and five of them were missing here: `POST /api/v1/comments/resolve` (it answered 404, so the comment button left for the item's own page), `POST /api/v1/status`, `POST /api/v1/attachments`, `GET /api/v1/wall` and `GET /api/v1/actor`. Each is now passed on to OpenVibe.Network's frame (`server/feed/frame.js`), as the feed already is, so Network's rules decide: which items are public, the limits, the body checks and the error codes. Only the person's own Bearer token goes along, never a cookie, and it is never logged. Their address goes as X-Forwarded-For, so Network counts them and not this server. Network's status and body come back unchanged, and a Network outage answers 502 `frame.unavailable`. The routes Community already had at the feed's addresses (a thread, its comments, votes, section reactions, posts, the feed) stay its own. In the OpenAPI document. Tests: `test/feed-frame.test.js`, `test/pulse-comments-chrome.test.js`.

- The feed can know which pastes are alike: each paste entry of `GET /api/v1/activity` (what OpenVibe.Network's feed collects) carries `alike`, `{ key, count }` from the same groups /pastes folds (the thirteen Muse invite codes of 12-28: `count` 12 and the key /pastes opens with "12 more like this"), or `null` when it stands alone. It is worked out over the newest 200 public text pastes by people, the ones /pastes folds, so a poll with `since` that brings one new code counts the ones before it, and a page of one still knows its group; an entry older than those 200 is `null`, even with alike ones beside it, because /pastes?open=<key> would open nothing for it (test: older-group-link-resolves); it is cached with the list. Private, unlisted, burn-after-read and locked pastes are never read for it and never count. In the OpenAPI document and the README. Test: `test/activity-alike.test.js`.

- /pastes filters take one row. On a phone (390 px) the search has its own row with one Filters button (the shared filter glyph, 44 px) beside it; it opens the kit's sheet with From, Show, Sort, Language and Clear, and its badge counts the filters that are set ("2"). The first paste now starts near 190 px, not 376 px. On a computer every control sits in one row at the search field's height, each saying its own name ("From: People"); the small labels above them are gone. With scripts a changed filter applies at once, the sheet stays open until it is closed, and Apply is gone; without scripts the filters stand in the page with Apply, as before. The address stays the state: Back puts the controls, the count and Clear back. A card beside a taller one ("12 more like this") now fills the room with more lines of its paste (the card shows up to 300 characters, was 220) instead of a gap between its title and its author, and says "…" only where it cut the paste (a paste of exactly 300 characters is shown whole). An address without a type is read as the server reads it: All from streams, Images for the language "image", else Pastes; Show at that default follows From and Language to theirs, and a Show someone chose stays in the address (`?from=streams&type=pastes`, in the pager and the canonical too), so the controls, the count and the list agree, on Back too. A slower answer to an earlier change no longer replaces the list or moves the address. Tests: `test/pastes-filters-chrome.test.js`, `test/pastes-from-streams.test.js`, `test/pastes-card-preview.test.js`.

- Offers and the pages after the first, two more fixes. A dotted name in an offer title now names the product in any form: "Invite code for Alpha.ai.", `Alpha.Ai`, `Alpha.co.uk` and `Alpha.com.au` are Alpha (the last part and a second-level `co`/`com`/`org`… are left out; a full stop after the name does not matter), so three such codes for three products stand as three cards, not one under the shared "ai" or "co". The store's pages after the 200-paste window are read from the window's last paste on (`GET /api/pastes?before=<pinned 0|1>:<id>:<created_at>`, newest-first lists only; an unreadable cursor is a 400), not by a place counted from the top: a paste saved through the API while the window was cached no longer shows the window's last paste again on page 9. Tests: `test/pastes-offers.test.js` (dotted names in any form; window-tail-after-insert).

- Offers stand as one card: a paste whose title (or, untitled, its first line) says invite, referral or promo code or link, in English, Korean, Chinese, Japanese, Spanish, Portuguese, Italian, French or German, is alike with the others of the same pool (signed-out people, or one person; 7 days; three on; never pinned, locked, AI moments or the viewer's own) that name the same thing (the title word most of them share once codes, numbers, dates, the offer words and the common words of such adverts are left out: Muse, Pickle, RE100에너지) or carry the same outside address (host and first part of the path). Worked out from the row when the list is read: no migration, no AI call. The thirteen Muse invite codes on /pastes on 12-28, each worded its own way, are now one card with "12 more like this". The newest on /pastes is folded over the latest 200 and every page is a full page of cards; the pages after it show no folded paste again and lose none, and past the 200 the store's own pages follow, unfolded. The count under the title still counts pastes. Tests: `test/pastes-offers.test.js`, `test/pastes-offers-chrome.test.js`, `test/pastes-alike.test.js`.

- Pastes that are nearly the same stand as one card: on /pastes and the home's Latest pastes, public pastes of the last 7 days by signed-out people, or by one person, that are nearly the same (a simhash over the words, kept at save in `pastes.alike_key`, migration 0056; numbers, codes, links and email addresses left out; Chinese and Japanese by character; at least 12 words, and only from three alike on) show as the newest with "N more like this", a plain link that opens the rest in place. Nothing is deleted, hidden or ranked: every paste keeps its page, search and feed entry and its place in the count, each page of the list still holds the same pastes, a signed-in person's own pastes always stand alone for them, and OpenVibe.AI's moment pastes from streams are never stacked (each its own card, in the streams lens and in all). On the home rail, an open group shows every member of the latest 48, in time order, and the twelve cards it shows closed stay as they are. "Show every paste" turns it off and is remembered. `GET /api/pastes` carries `alike: { count, key }` on each member. Older pastes get their key in batches while the app runs. The key takes time in line with the paste's length (a link or address pattern starts only where its run of characters starts: 512 KB without a space took minutes on the request's thread). Test: `test/pastes-alike.test.js`.

- A picture made for named people, or offered to somebody, keeps them while the unsafe-image review cannot answer: a failed review makes the share private and leaves its members, its pending transfer and its access requests in place, so the retry that clears the picture gives it back to exactly those people. While it is pending only its owner can open it, and a transfer cannot be accepted (409 `paste.review_hidden`, as for a hidden picture); a review that finds hidden or quarantined content still removes them all. Test: `test/paste-review-outage-keeps-people.test.js`.

- `/p/:slug/raw` of a paste that burns after reading counts the read first, in one statement, and decides from the count it gets back, as the page does: of two reads at the same moment only one gets the text. Test: `test/paste-burn-raw-once.test.js`.

- New paste: text you pasted before no longer opens the old paste, which was made with its own visibility, burn and title. The page says "You already pasted this" with Open it and Create another, and Create another makes a new paste with the form's settings (`keep_both`). The form posted without a script shows the same notice; a picture the server finds already uploaded gets it too. The notice and its Create another belong to the draft that was sent: an answer that arrives after the person switched between text and picture, or changed the text or the picture, shows no notice, and a change after the notice removes it, so Create another never sends `keep_both` for a different draft. It wears the shared picker's duplicate row (`ov-upload__duplicate-actions`, kit buttons 44 px on touch), already loaded on the page, so the home page's stylesheet budget is unchanged. Test: `test/paste-again-says-so.test.js`.

- Give each Quest achievement group one durable discussion and Around OpenVibe forum thread; embed the same rich card and publish content-free refresh events after reply and like changes. A card Network returns for another item (a Quest card for a Games ref) is no card and no thread: the card's id must be the ref asked about. Both pages (`/c/…` and the forum thread) follow their last lookup: an achievement withdrawn meanwhile is 404, one Network could not answer for is 503, and neither shows the saved replies (the comment and forum APIs answer the same, and ask once more after shaping their answer, so an item withdrawn mid-read returns nothing it had read). An author's own edit or delete of their comment (API or the `/c` delete form) does not wait on Network; anyone else still sees 404/503. Its answer then is the author's own comment only, without the name, username or subject of whom it replied to, unless Network, asked after the write, still lists the achievement as public (the Undo alike). A refresh event is queued only when Network, asked again right before the write, still lists the achievement as public: an author's Undo, edit or delete (on Community or in the forum) of a withdrawn, unavailable or hidden one still happens and announces nothing. Test: `test/achievement-shared-discussion.test.js`.

- A picture that burns after reading, loaded twice at once by its reader: the slower load says "already read" (410), not "Not found" (404).

- A picture the unsafe-image review makes private takes its Pastes board thread with it: a `sex_acts` or `minor_sexual` answer, or a review that could not reach Vision, now hides the thread, so what was said under the paste is no longer public (and an Undo of a later delete has nothing to bring back). A retry that clears the picture shows the thread again only if the paste is then live and public, read in the same statement: one its owner wanted link-only or private, one deleted while Vision answered, or one a newer review hid meanwhile stays hidden (the retry no longer reopens a paste a newer review closed). Migration 0051 hides the threads the review left on the board before this. A late answer about a picture that has since been replaced no longer overwrites the newer picture's review (a staff censor reviewed `sex_acts` while a retry's Vision call about the old picture was out came back public; two replacements answered out of order left the hidden one reopenable), and a clearing retry publishes only the picture it cleared. The retry restores the audience the paste had when its review failed, not the one asked at upload (a link-only picture whose replacement Vision could not review came back public), and an owner's or staff's "private" set while the review is pending is the one it restores. A pending, hidden or quarantined picture is its owner's and staff's alone in the access check itself, so a share row the failed review could not close no longer keeps it public. Test: `test/paste-review.test.js`.

- A screenshot that burns after reading is seen by the person it is for: opening its page is the one read, and the page loads the picture through a one-time address that holds it for that reader for ten minutes (`?read=…`, kept only as its sha256, migration 0050). The picture goes once it has been delivered to them, and the paste with it; a second reader, before or after, gets the "already read" page, and a Media that does not answer leaves the hold for the next try. The API's `screenshot_url` and the Download link carry the same address for that first reader. A link preview, a crawler or a HEAD request gets a page that says only that the paste burns after reading, and never spends the read; the owner's own looks never count. A preview is asked as its viewer: a private, deleted or already read paste answers it 404/410 as it does a person, never "this paste burns after reading". A preview or a HEAD request of the Download link spends nothing either. The read's count and the hold are one statement, so a second page open at the same moment no longer deletes the first reader's held picture. Test: `test/paste-burn-screenshot-read.test.js`.

- An Around OpenVibe thread leaves every list once its feed item is deleted or made private: the board, the board index's last post and newest topic, the sitemap, the forum's RSS feeds, the network menu card and Search (a tombstone), not only the thread's own page. One check decides for all of them (`aroundThreadPublic`, Network's answer kept a minute; a failed lookup hides the thread), and the lists read on past a hidden thread so they stay full. Test: `test/around-forum.test.js`.

- A picture the unsafe-image review hid, quarantined or has not finished stays private in the share sheet too: the sheet offers only private for it, and `PUT /api/v1/paste/:slug/share` refuses public, link and people with 409 `paste.review_hidden`, as `PUT /api/pastes/:slug` and the bulk action already did. The review now marks the paste before it closes the share row, so a sheet change made at the same moment ends private as well. Test: `test/paste-review.test.js`.

- A paste that burns after reading is only spent by the person who reads it. `GET /api/pastes/:slug` asked by a link preview, a crawler or a HEAD request answers 409 (`paste.burns_after_reading`; 410 once it has been read) and spends nothing, as the page already did; its owner's own looks are answered as before. The comment form, its delete and its undo answer "This paste burns after reading, so it takes no comments" (409) without spending the read, and no longer a 500 for a paste that is not there. `/new?fork=` of somebody else's burn paste is the plain form and spends nothing. A HEAD of `/p/:slug/raw` spends nothing either. Test: `test/paste-burn-look.test.js`.

- A picture's description says who wrote it (plan 115: an AI description that was wrong read as the poster's own words). `POST /api/v1/posts` takes `alt_source: 'ai' | 'person'` beside each picture's `alt`; it is kept with the picture (`attachments.alt_source`, migration 0048) and returned with the post. On a forum post an AI description reads "AI description: …" to a screen reader, and a line under the pictures says "Picture description by AI. It can be wrong." An AI description never names a post: a picture-only post is named by the person's own description, or else neutrally ("Shared a picture · <time>" for the thread, "A picture" for the paste), and two such posts in a row are still two posts, not "a duplicate" (the repeat check compares the pictures too). The paste's page reads each picture by its own description (AI's marked, a person's or an older one as written, none a neutral "Picture, no description"), never by the title, which may be the post's words or another picture's description. A picture without a description, or a caller that does not say, is not marked; any other `alt_source` is refused (400) on every route that takes pictures (a thread, a reply, a post), never read as "not said". Test: `test/feed-post-paste.test.js`.

- A post with pictures also makes one paste (plan §AB.36, the owner: "when you put images in the feed, it should go to paste automatically, which also makes a community forum post … interconnected"): the post's pictures, the post's words as the paste's text, the poster as its owner, public as the post is. The paste opens the post's own forum thread, so the post, the paste and the thread are one thing: the post's feed item carries the paste's address and the thread's, the paste's page links back to the post, and a comment on the post and a comment on the paste are the same comment. A post without pictures makes no paste, and the same post again makes nothing new (it is idempotent on the post id). Test: `test/feed-post-paste.test.js`.

- /pulse is the shared feed now: the same component the menu's Feed tab draws (openvibe-shared's ov-home.js,
  `OpenVibeHome.feed`), on the same Network feed, so the two can never drift apart. Community's own Pulse list —
  its "Everything / People / AI / System" tabs, its rows and its "Older" links — is gone, and so is the Events
  "show N new items" bar it carried. The page renders the first page of that same feed on the server for the
  crawlers and for a reader without JavaScript; the script replaces those cards with the shared ones. When Network
  does not answer, the page still answers and says the feed is loading. Test: `test/pulse.test.js`.

- A comment may carry a file the person uploaded through Media's composer (composer.attachment@1): a video, a
  picture, an audio, a PDF or a text file. The comment names it as `{ media_attachment_id }` (in the JSON and in
  the no-JS form's field), Community asks Media (with its service token, naming the person) whether it exists, is
  the person's and may be carried, keeps it with the comment so it lives as long as the comment does, and stores
  what Media answers: the kind, the type, the poster, the playback (url, mime, ready), the length and the size.
  The public reference carries them, so a page can show a player for a video. Another person's attachment is a
  404, exactly like one that does not exist; an executable is refused; at most four files. The old file upload
  path is untouched. `migrations/0039_comment_attachments_video.sql`. Test: `test/comment-media-attachments.test.js`.

- The forum's reply and new thread boxes and the inline comment thread are the shared composer v2 (openvibe-shared
  4.215.0, `OpenVibeComposer.mount`): the reply and a comment use the comment preset, a new thread the post preset, and
  each keeps its form's action, a reply's parent and its no-JS post. Tests: `test/composer.test.js` at 390 px and the
  shared `test/inline-composer-chrome.test.js`.

- A Live recording, clip or "went live" card names its channel's person: the one subject Community knows by that
  username, none when two share it. 70 of 112 Live recordings and clips since 11-01 had no subject, so the Following
  feed never showed them and one streamer's evening folded as two runs. An update fills a card that had no person; a
  card's person never changes once known. Test: `test/pulse-sources.test.js`.

- The Feed folds a person's run of one kind on one site while each card is within two hours of the run (it was 15
  minutes from the run's first card): 11-11's feed showed one streamer's evening of restarts as nine rows and another's
  morning of uploads as five "added 2 videos" rows. A trending card is skipped when the page already shows its link or
  its title ("Recording: " aside), a folded run's own cards included; before, a trending card could repeat a Pulse
  card further down the page. Test: `test/feed-api.test.js`.

- Community records `orientation applied` on new Media image objects after Media normalizes their EXIF before upload.
  This keeps already-corrected screenshots and attachments out of the later AI orientation queue. Test:
  `test/attachments.test.js`.

- Community paste screenshots and forum attachments now send source image bytes to Media's shared EXIF normalizer
  before upload. Media applies orientation to pixels and removes camera/location metadata; Community stores the
  normalized image hash and byte size. The screenshot upload, censor replacement, and forum attachment paths had
  stripped EXIF before orientation was applied. Tests: `test/attachments.test.js`, `test/paste-sharing.test.js`.

- Keep every Pulse row when paging the Feed, include trending cards within `limit`, and apply live/stream filters after resolving current live status.

- **The wide Feed** (owner, 11-09: "one huge feed of everything, all the data, SDK and API enabled"). Pulse now carries
  every kind the menu's Feed draws — `wiki` (new and updated articles), `quest` (a finished quest's badge), `chat` (a
  busy public room hour), `event` (Today's calendar) and `member` (a day's new Network accounts, "5 people joined
  today") — beside live, clip, video, pic, post, meme, game and update. Wiki and Chat arrive over Events
  (`wiki.page.updated`, `chat.room.message.created`); Today, Network and Quest are read by the due-based
  `server/pulse/sources.js` (next run per source in `pulse_source_runs`), never while a feed request is answered.
  - `GET /api/v1/feed` keeps its shape and gains `text` (the first 280 characters), the first `picture_url` of
    Community's own posts and pastes, Community's own `counts` (views, likes, comments), and the `site=`, `q=` and
    `following=1` filters (the signed-in person's Network follows).
  - `POST /api/v1/posts { text, pictures: [{ media_id, alt }] }` posts up to four pictures (alt required), uploaded
    through Media, and the post is in the Feed at once. Attachments remember the alt text.
  - `migrations/0024_feed_wide.sql` (expand): `pulse_items.text`, `attachments.alt`, `pulse_source_runs` and
    `pulse_quest_people`.
  - Contracts: `community.feed-item@1`; SDK: `ov.community.feed()` and `ov.community.posts.create()` (their own PRs).

- **The forum moved from `/s` to `/forum`** (design 2026-11-07, section 13 "URLs people already know"). The board
  is `/forum`, a space `/forum/<space>`, and a thread `/forum/<space>/<thread>` (the `/t/` segment is gone);
  `/forum/new` and `/forum/discuss` replace `/s/new-space` and `/s/discuss`. Every old `/s` address answers a
  permanent redirect with the query kept — 301 for reads, 308 for form posts, so `/s/<space>/t/<slug>` becomes
  `/forum/<space>/<slug>` without losing a method or body.
  - A thread slug may never be one of a space's own sub-route words (`new`, `log`, `settings`, `feed.xml`,
    `moderators`, `chat-room`, `members`, `about`, `search`, `rules`, `wiki`, `edit`, `discuss`): a title that would
    make one takes `-2`. A space may not take `new`, `discuss`, `feed.xml`, `search` or `about`.
  - Sitemap, robots (`/forum/*/new`), IndexNow pings, feeds, `llms.txt`, canonical links and BreadcrumbList
    (`Forum › Space › Thread`), Search documents, Pulse items, `community.thread/post.created` URLs and the Discord
    relay all use `/forum`.

- **Locked pastes** (Locker design 2026-11-06, "The pilot, spelled out: locked pastes"). A new text paste can be
  locked: the browser seals it, Community stores the envelope and never sees the content key.
  - `POST /api/pastes` takes `locked: true` and `envelope: <base64 locker.envelope.v1>` **instead of** `content`; a
    request with both, a bad envelope, a public audience, a burn-after-reading lock or a screenshot is refused.
    `migrations/0020_locked_pastes.sql` adds `locked`, `lock_kind`, `envelope` and `title_shown` to `pastes`
    (expand-only), and openvibe-sdk/share's own columns since 0.85.0 (`shares.lock`, the members' `key_slot`, the
    transfers' `key_slot`, `reseal_nonce_base`).
  - The title lives inside the envelope unless the owner ticks "Show the title to people who can open it". A people
    lock names its people with a key slot each, checked against Network's key directory; a password or link lock is
    opened from the link. The audience follows the lock (`people` or `link`), and a locked paste is never public: no
    list, feed, sitemap, `llms.txt`, Search document, JSON-LD or related list ever has it.
  - The page opens the envelope with `OVLocker.open` (`/shared/ov-locker.js`) and shows the plaintext there; raw and
    download serve the bytes as `application/octet-stream`, named `<slug>.ovlk`. No highlight, summary, preview or AI
    pass. Comments stay open and say they are not locked. Copy, Share, Delete remain; Fork, edit and burn are refused.
  - Removing somebody from a people lock re-seals the content under a fresh key (`onReseal` stores the bytes in the
    same transaction, before the member goes).
  - `docs/locked-pastes.md` at `/docs/locked-pastes`, linked from `llms.txt`, with the document format and the agent
    path (`openvibe-sdk/locker`).
  - `openvibe-sdk` v0.89.0 and `openvibe-shared` v4.116.1 (the share sheet’s Locked part, `OVLocker.seal`, and a transfer’s key slot).
  - After Opus's review: while Lock it is on, /new's Visibility column becomes one read-only line naming the lock's
    audience ("For the people on the list", "Anyone with the password", "Anyone with the link") and comes back when it
    is off; the locked page's primary action is the card's own (unlock, password, link key), its file is one quiet
    "Download the locked file (.ovlk)" line under the card with the hint that it opens only with the key, and its meta
    line keeps the author, date, views, locked and audience chips but no language or line count.

- The screenshot move script (2026-11-06) no longer reads a 404 from Media's community tenant as "already gone": for a
  `legacy:live:paste:<slug>` object it keeps `previous_media_ref` and retires the object through Media's internal legacy-paste
  route. `--apply` pages with an id cursor and reaches every paste in one run, `--retire-ids <file>` retires named objects
  whose paste record was lost (one Media id per line), and the dry run prints the moves, retires and refusals it would make.
- The screenshot move script also retires an old Community v1 file object (`legacy:community:file:<key>`, app
  `community`, kind `file`) through Media's internal legacy route when DELETE answers 409
  `media.object.legacy_managed`. Before retiring it, the script reads Community's own tables (pastes, posts,
  attachments, submissions) and leaves the object in place when any other row still references the Media id, keeping
  `previous_media_ref` for a later retry; the summary counts those as `referenced` and names the tables. Test:
  `test/move-screenshots.test.js`.
- Review follow-up: a failed review keeps the owner's requested visibility/audience/NSFW choice in
  `review_requested_*`; `server/pastes/review-retry.js` retries pending reviews with backoff and restores the
  visibility and share audience when Vision later says fine. Migration `0018_paste_review_retry.sql`, Contracts
  v0.294.0.
- Sharing reaches pastes (design 2026-11-06, the pilot): `openvibe-sdk` v0.85.0 and `openvibe-shared` v4.114.0, with
  `openvibe-contracts` v0.291.0. `migrations/0015_sharing.sql` adds openvibe-sdk/share's tables (expand), and
  `migrations/0016_sharing_backfill.sql` registers every existing paste once (public→public, unlisted→link,
  private→private, owner = its owner subject; an ownerless paste belongs to Community itself). Every read path asks the
  one check, `canView`: the page, raw, download, the screenshot proxy (a Media URL is never put in HTML), the JSON API,
  comments, the lists, the feed, llms, the sitemap and link previews (people/private pages give a generic card and no
  paste JSON-LD). A person not on the list gets a 404 with `OVShare.gate` ("Ask for access" signed in, "Sign in"
  otherwise); a pending transfer's recipient previews the paste with `OVShare.offer`. The page's Share button is
  `data-ov-share-sheet` against the uniform `/api/v1/paste/:slug/share` routes. `POST /api/pastes` takes `audience`,
  `members` and `transfer_to` (one call makes a paste only two people can open and offers it). Screenshots upload to
  Media as private objects; `npm run screenshots:private` re-hosts the existing unlisted ones. Burn-after-reading
  pastes cannot use `people`. `docs/sharing.md` has the curls; `/docs/sharing`, `/llms.txt` and `/llms-full.txt` link it.
- Unsafe-image review (VIS-6): image pastes are reviewed by OpenVibe.Vision (`OV_VISION_URL`) before they are
  returned. `fine` keeps its visibility, `sex_acts` becomes private and NSFW, `minor_sexual` becomes private,
  NSFW and quarantined with the operator report id. A Vision outage makes the paste private and pending; the
  owner cannot re-publish a reviewed paste. A hidden review also closes the paste's share row and removes its
  members, so the sharing gate cannot reopen it. Migration `0017_paste_reviews.sql`, `server/pastes/review.js`,
  tests `test/paste-review.test.js`.

- Threads carry content labels (L1, labels and choices, 2026-11-02): `migrations/0013_thread_content_labels.sql` adds
  `threads.content_labels` (`{ labels, suggested }`, common.content-labels@1). The author or a moderator sets them on the
  new-thread form, in a Labels box on the thread, or with `PUT /api/v1/spaces/:space/threads/:slug/labels`. Lists and
  thread pages in both styles show them in words and carry `data-ov-labels` with the author's subject, so each reader's
  own choice on openvibe.network (Shared's ov-labels.js) shows, blurs or hides them, and the author always sees their
  own; a thread's own page is opened, so hide covers it instead of emptying the page. Ticking nothing clears them.
- The forum publishes its moderation (market outcome 5): `migrations/0012_forum_moderation_log.sql` adds `forum_moderation_log`, and every moderator lock, unlock, pin, unpin, post/thread delete and status change writes one row in the same transaction, with the optional rule and reason the forms now take. The row names the actor's role only (staff, moderator, owner, automatic), never their Network subject. `GET /s/:space/log` (and `GET /api/v1/spaces/:space/moderation-log`) shows the newest 100, with a removed thread shown as "a removed thread"; public spaces publish it, private spaces keep the same sign-in rule as their page.
- Each thread has an RSS feed of its newest 50 posts (`GET /s/:space/t/:slug/feed.xml`), the space and thread pages advertise their feeds in the head, and each shows a small RSS link.

- The forum is Community's again (owner decision, 2026-10-08). Reverts #19: `server/forum/*`, `server/relay/*`, `server/{chat-rooms,votes}.js`, `server/vip/*`, `server/render/{board,forum}.js` and their pages, feeds, search documents, events, migrations and suites are back, and `/s`, `/s/*` serve the forum here instead of a 301 to Space. Later changes are kept: the pin bumps, the Events move to openvibe.events (`connect-src`, the Pulse stream URL), and the `community.*` capability ids. `migrations/0006_contract_forum.sql` is gone: it drops the forum tables and never ran in production, so it must not. OpenVibe.Space becomes code hosting and "spaces" and redirects every forum URL here.
- The forum capability ids Community serves (`community.post.create`, `community.space.read`, `community.space.manage`, `community.thread.read`) are retired in the currently pinned openvibe-contracts; until the release that makes them active again, `server/identity/capabilities.js` decides those grants locally with the library's own matching rule.
- `test/account-data.test.js` closes its database; the post-#19 SDK left PGlite's idle timer keeping the process alive, so the file never exited.
