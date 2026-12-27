# rinka screenshot assets

The three SVG files in `store/screenshots/` are deterministic, reviewable sources at 1280x800. They use dummy data only and are labeled `NOT FIREFOX OBSERVATION`. They are schematic store previews, not evidence that Firefox observation or AMO review has passed.

Generate PNG files with the Node.js 22 build tool and no third-party packages (not required by the Go host at runtime):

```sh
node --experimental-strip-types --no-warnings tools/build-screenshots.ts
```

The default output is `store/screenshots/png/`, which is ignored and excluded from source packages. An explicit output directory outside the source tree can be supplied as the first argument; other directories inside the source tree are refused. Two generations from unchanged SVG sources are byte-identical.

Before AMO submission, capture or verify the final 1280x800 images in Firefox 140 or later with dummy accounts and dummy page data. Replace or approve these schematics through that Firefox観察 gate, then run AMO validator and reviewer manual review. Name and Add-on URL availability also remain unconfirmed.
