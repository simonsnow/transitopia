# config/basemap

The site's basemap area ([docs/DESIGN.md → Feeds, operators and rail networks](../../docs/DESIGN.md#feeds-operators-and-rail-networks)): Geofabrik's boundaries of British Columbia, Alberta and Washington, unedited (Osmosis `.poly`), which `pipelines/tiles.ts` (`REGIONS.site`) clips the Protomaps build to. Fetched 2026-12-29 from `https://download.geofabrik.de/north-america/{canada/british-columbia,canada/alberta,us/washington}.poly`.

They're kept here because they hardly change and Geofabrik's server refuses some GitHub Actions runners for as long as they retry (2026-12-28 and 12-29), which failed the weekly build. To add a province or state, add its file and name it in `REGIONS.site`.
