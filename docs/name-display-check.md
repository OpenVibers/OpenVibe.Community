# Visible names and intentional handles

Use `display_name || username` (or the matching camel-case fields) for a person’s visible name. Keep usernames in links, lookup keys, mentions and copyable identifiers. Mark an intentionally decorated handle with `data-ov-handle`; Shared still applies its equipment but leaves its spelling alone.

Run `ov test test/visible-names-use-display-spelling.test.js`. It uses Shared’s `name-display-audit` whole-tree check. Exact exceptions and their reasons live in `test/name-display-exceptions.json`; stale entries fail. Do not add a file-wide exemption.

The check uses `openvibe-shared/name-display-audit` from the pinned `openvibe-shared` (v4.547.0 or newer, package.json); there is no path override, so CI and local runs always audit with the released code. A change to the audit itself is tested in OpenVibe.Shared and reaches this repo through the normal pin round. The check never silently skips a missing dependency.
