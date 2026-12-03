# binderly-data

The daily price mirror and legal pages for the Binderly app.

* Once a day a GitHub Action downloads the One Piece card data from [tcgcsv.com](https://tcgcsv.com) (one polite pass, ~180 requests,
  identifying User-Agent) and publishes it as static files on GitHub Pages. The phones read **these** files, never tcgcsv directly,
  as tcgcsv asks of user-facing apps.
* `data/meta.json` - what the app checks first. `data/prices.json` - every price in ~240 KB. `tcgplayer/68/...` - the same
  paths and JSON shape as tcgcsv, used by the app to discover new sets.
* If tcgcsv returns something broken (far fewer sets/prices than yesterday, an HTML error page) the build **fails** and the last
  good site stays online.
* `content/privacy.md` and `content/terms.md` are the source of the app's privacy policy and terms pages.

Run locally: `node scripts/build.mjs` (writes `site/`), tests: `npm test`.
