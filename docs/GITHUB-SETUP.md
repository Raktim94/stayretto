# GitHub settings only the owner can change

These could not be applied by the tools used to build the repository (settings writes were blocked). Run them once, logged in with `gh auth login`.

## 1. Description and topics
```bash
gh repo edit Raktim94/nodedr-hotel --description "Open-source hotel management software: reservations, billing, night audit, housekeeping, restaurant, payroll (AGPL-3.0)" --homepage "https://hotel.nodedr.com" --add-topic hotel-management --add-topic property-management-system --add-topic hotel-software --add-topic restaurant-pos --add-topic payroll --add-topic night-audit --add-topic self-hosted --add-topic open-source --add-topic agpl --add-topic nodejs --add-topic sqlite
```
Set `--homepage` only once the site is live.

## 2. Social preview image
Settings > General > Social preview > upload `docs/social-preview.png` (1280x640).

## 3. Labels
```bash
for l in "question:d4c5f9" "feedback:fbca04" "good first issue:7057ff" "help wanted:008672" "compliance:b60205" "channel-manager:0e8a16"; do gh label create "${l%%:*}" --color "${l##*:}" --repo Raktim94/nodedr-hotel --force; done
```

## 4. Protect `main`
Settings > Branches > require the `tests` check to pass before merging, and block force pushes.

## 5. Security
Settings > Code security: enable private vulnerability reporting, Dependabot alerts and secret scanning.

## 6. Make it public (your decision)
Before you do: confirm nothing private is in the history (`git log --stat | grep -i secret` returns nothing; there are no keys in the repo), the README states the limits, and `hotel.nodedr.com` is live or you remove the homepage link. Then Settings > General > Change visibility. Afterwards update `repository_public` in the acweb registry.

## 7. First release
```bash
git tag -a v0.2.0 -m "NodeDR Hotel 0.2.0 (pre-release)" && git push origin v0.2.0
gh release create v0.2.0 --prerelease --title "0.2.0 (pre-release)" --notes-file CHANGELOG.md
```
The release is marked pre-release on purpose: the software has not been used in a live hotel.

## 8. Discussions (optional)
Enable Discussions and create categories "Q&A", "Show your hotel" and "Ideas". Pin one welcome post that links to the pilot plan.
