# Santa Sleigh Tracker
 
A live street map showing where your community Santa sleigh (or float, or parade) is right now, the route it has taken, and an honest warning when contact is lost. It runs as a single Cloudflare Worker and embeds in any website with an iframe.
 
Originally built for [Cranleigh & District Lions Club](https://www.cranleighlions.org/) in Surrey, UK.
 
![The map on a phone, showing Santa, his route and a green "Santa is on his way!" banner](docs/map-preview.png)
 
*Screenshot from a local test. The plain grid stands in for the OpenStreetMap streets you'll see live.*
 
## What it does
 
- Shows Santa as a marker on an OpenStreetMap street map, gliding to each new position, with the route drawn behind him.
- Shows a banner based on the time since either tracker was last heard from:
 
  | Time since last contact | Banner |
  | --- | --- |
  | Under 30 s | Green: "Santa is on his way!" |
  | 30 to 90 s | Amber: "Santa's signal is weak" |
  | Over 90 s | Red: "We've lost contact with Santa's sleigh", with the last-seen time, and a grey Santa |
  | Outside tour times | "Santa's sleigh isn't out right now", with the next visit |
 
- Tells the difference between Santa losing signal and the viewer losing their own connection.
- Supports two trackers on different mobile networks. Santa's position comes from whichever tracker's position changed most recently, judged by the GPS fix's own timestamp. A tracker that keeps reporting the same coordinates still counts as contact, but can't pull Santa back to an old spot, and a backlog uploaded after a signal gap fills in the route without pulling Santa backwards. The map also ignores any update older than the one it is already showing.
- Optional planned stops for each date, shown as gift icons with a name and approximate time.
- Only exposes the sleigh's position during scheduled tour times.
 
## How it fits together
 
```
[GPS trackers] --mobile data--> [Traccar server] <--API, token kept secret-- [Cloudflare Worker] <--every 5 s-- [Map page in an iframe on your site]
```
 
1. The trackers send their position to [Traccar](https://www.traccar.org/), an open-source GPS tracking server. The hosted service run by Traccar's developers avoids running a server yourself.
2. The Worker (`worker.js`) asks Traccar for the route and last contact time, using an API token stored as a Cloudflare secret. It does this only during tour slots, caches each answer for 5 seconds for all viewers, and passes on only latitude, longitude and time.
3. The Worker also serves the map page itself, which you embed in your website.
 
## What you need
 
| Item | Notes |
| --- | --- |
| GPS tracker(s) | Built and tested with two [Teltonika FMC920](https://wiki.teltonika-gps.com/view/FMC920_First_Start) units. Any device Traccar supports should work, but only the FMC920 has been tested. |
| A data SIM per tracker | Use different mobile networks if you can. On our test drive, one network alone would have shown "lost contact" five times in 56 minutes; with both, the public saw it once. |
| A Traccar account | Hosted or self-hosted. The Traccar web address must be a hostname over HTTPS, because Cloudflare Workers can't fetch bare IP addresses. |
| A Cloudflare account | The Worker runs on Cloudflare Workers. See [Costs](#costs). |
| A website | Anything that lets you paste an `<iframe>`. |
 
## Setup
 
### 1. Configure the trackers (Teltonika FMC920)
 
Use Teltonika Configurator, connected over USB.
 
**The Configurator version must match the tracker's firmware branch.** The Configurator's version name contains the branch it's built for, e.g. `B.4.00` for firmware 04.00.xx. A mismatch connects fine but fails on save with "Failed to save configuration". Firmware 04.00.00 Rev 14 worked with Configurator 1.8.10_B.4.00_R.7.
 
| Configurator tab | Setting | Value |
| --- | --- | --- |
| GPRS | APN name, username, password | From your SIM provider |
| GPRS | Domain | Your Traccar server's device address |
| GPRS | Port | Traccar's Teltonika port (5027 by default) |
| GPRS | Protocol | TCP |
| System | Data protocol | Codec 8 |
| System | Sleep mode | Disable |
| System | Static Navigation | Disable |
| System | Ignition Source | Power Voltage, Low Voltage 13200 mV (the voltage a 12 V vehicle shows with the engine running; check yours) |
| Data Acquisition | On Stop: Home, Roaming and Unknown | Min Period 10, Min Saved Records 1, Send Period 10 |
| Data Acquisition | Moving: Home, Roaming and Unknown | Min Period 10, Min Saved Records 1, Send Period 10. Leave Min Distance, Min Angle and Min Speed Delta as they are: they only add extra records on turns and speed changes. |
 
Set all six data acquisition columns (On Stop and Moving, for each of Home, Roaming and Unknown). A SIM that registers as "roaming" uses its own column. On our trackers the Moving columns were still at Min Period 300 and Send Period 120, which left gaps of a minute or more while the sleigh moved slowly. See [Known issues](#known-issues).
 
**Why Static Navigation is off.** It freezes the reported position whenever the tracker thinks it's stationary. With Movement Source set to Accelerometer (as ours were), a sleigh towed smoothly at walking pace doesn't register as moving, so both trackers froze for up to 22 minutes and then jumped 230–450 m to catch up. With Static Navigation off and both data acquisition profiles set to 10 seconds, it no longer matters whether the tracker thinks it's moving or stopped.
 
**After saving, check every value.** Click **Save to device**, then **Load from device**, and check the System and Data Acquisition tabs show what you set. Keep a backup with **Save to file** before changing anything.
 
Insert or remove a SIM only with the tracker unpowered.
 
### 2. Register the trackers in Traccar
 
Add each tracker as a device, with its IMEI as the identifier. Check both show as online with a position.
 
Then generate an API token for the account, with an expiry date after your last tour date. Test it before going further:
 
```
curl -H "Authorization: Bearer YOUR_TOKEN" https://YOUR-TRACCAR-ADDRESS/api/devices
```
 
You should get a JSON list of your trackers. If you get a Java stack trace mentioning `NegativeArraySizeException`, the token is incomplete: Traccar API tokens are long (around 150–200 characters), so check nothing was cut off when copying.
 
### 3. Edit the settings in `worker.js`
 
Everything you need to change is in the `CONFIG` block at the top of `worker.js`:
 
| Setting | What it does |
| --- | --- |
| `schedule` | Tour dates and times in UK local time (see below) |
| `placeName` | Your town or village, used in messages such as "Thank you, Cranleigh!" |
| `minutesBefore`, `minutesAfter` | Widens every slot, e.g. so the map doesn't switch off at exactly the end time if the sleigh runs late |
| `delayedAfterSeconds`, `lostAfterSeconds` | When the banner turns amber and red (default 30 and 90) |
| `pollSeconds` | How often each viewer's map checks for an update (default 5) |
| `cacheSeconds` | How long the Worker reuses one Traccar answer for every viewer (default 5) |
| `mapCentre`, `mapZoom` | What the map shows when there's no position |
| `allowedEmbedders` | The only websites allowed to show the map in an iframe |
 
**Times are UK local time.** The Worker converts them correctly for both GMT and BST. To use it elsewhere, change the `LONDON` time zone constant.
 
The schedule looks like this:
 
```js
schedule: [
  { date: "2026-12-03", start: "18:00", end: "20:00" },
  { date: "2026-12-06", start: "16:45", end: "20:00", stops: [
      { name: "Village Green", time: "17:15", lat: 51.14123, lon: -0.48765 },
  ] },
  // Test slots turn tracking on but are never announced as the "next visit":
  { date: "2026-11-20", start: "19:00", end: "21:00", test: true },
],
```
 
`stops` is optional. Stops appear from midnight on that date until the slot ends. A stop with a missing or invalid value is skipped and logged.
 
Outside the scheduled slots, the Worker never asks Traccar for positions, so the sleigh's location (including where it's kept) is never public.
 
### 4. Deploy to Cloudflare
 
You need two settings on the Worker:
 
| Name | Type | Value |
| --- | --- | --- |
| `TRACCAR_URL` | Text (variable) | Your Traccar web address, e.g. `https://server.traccar.org` |
| `TRACCAR_TOKEN` | Secret | Your Traccar API token |
 
**Option A: the Cloudflare dashboard**
 
1. Go to **Workers & Pages**, create a Worker from the "Hello World" starter, name it, and deploy it. Don't use the option to upload files: it rejects `worker.js` with "This uploader does not yet support projects that require a build process".
2. Click **Edit code**, replace everything with the contents of `worker.js`, and deploy.
3. Under the Worker's **Settings → Variables and Secrets**, add `TRACCAR_URL` and `TRACCAR_TOKEN`.
 
**Option B: Wrangler (the Cloudflare command-line tool)**
 
1. Edit `wrangler.toml` and set `TRACCAR_URL`.
2. Run:
 
```
npx wrangler@3 login
npx wrangler@3 secret put TRACCAR_TOKEN
npx wrangler@3 deploy
```
 
To try it locally first, copy `.dev.vars.example` to `.dev.vars`, put your token in it, and run `npx wrangler@3 dev`. `.dev.vars` is in `.gitignore`, so the token won't be committed.
 
Open the Worker's address in a browser. Outside a tour slot you should see the map with "Santa's sleigh isn't out right now".
 
### 5. Embed it in your website
 
Paste this into an HTML block, replacing the address with your Worker's:
 
```html
<iframe src="https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/" title="Santa's sleigh tracker" width="100%" height="650" style="display:block;width:100%;height:80vh;min-height:500px;border:0;border-radius:8px" loading="lazy"></iframe>
```
 
Keep it on one line. On a WordPress site using the Divi theme, a version split over several lines was saved with a stray `>` after the address, which cut off the size settings and left a 300 × 150 box. If that happens, view the page source and check there's no `>` before `title=`.
 
In Divi, to make the map wider than the content column, widen its row: the row's settings, then **Design → Sizing**, with Width 100% and a larger Max Width.
 
If the map shows at the Worker's own address but not on your site, add your site's exact address to `allowedEmbedders`.
 
### 6. Test drive
 
Add a test slot covering a time you can drive the route, deploy, and open the map on your phone. Add `?status=1` to the end of the address to see how many trackers are reporting.
 
- [ ] Santa appears and the banner turns green when the slot starts.
- [ ] The route draws behind him.
- [ ] Unplugging both trackers turns the banner amber after about 30 s and red after about 90 s.
- [ ] Stopping for a few minutes keeps the banner green and the line solid (see [Known issues](#known-issues)).
- [ ] Driving for a few minutes at walking pace keeps Santa moving with the vehicle, rather than standing still and then jumping ahead.
- [ ] The map switches back to "isn't out right now" when the slot ends.
 
## Route drawing
 
The route is always continuous. It's drawn solid where position updates are less than 60 seconds apart, and dashed across any longer gap.
 
## Costs
 
| Item | Notes |
| --- | --- |
| Cloudflare Workers | The free plan allows 100,000 requests a day. At one update every 5 seconds, 100 viewers watching a 2-hour tour make about 144,000, so a busy night needs the paid plan. Check Cloudflare's current pricing. |
| Traccar | The hosted service is a monthly subscription. Check Traccar's current pricing. |
| SIMs | Data use is small, but check your tariff. |
| Map tiles | OpenStreetMap tiles are free to use within the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/), which requires the attribution the map shows and offers no service guarantee. |
 
## Known issues
 
- **The tracker settings above haven't been through a full test yet.** They come from our first live tour (3 December 2026), where:
  - Static Navigation froze both trackers at walking pace.
  - The trackers made almost no records for 59–194 seconds at a time after they switched to their Moving profile, still at Min Period 300 and Send Period 120. Each gap showed a false amber or red banner, although the mobile signal was fine.
 
  A walking-pace test with the new settings is still to come. Run the test drive in step 6 before relying on them.
- **Gaps while stopped with the engine off.** On an earlier test drive, during a 3-minute stop with the engine off, both FMC920s went up to 140 seconds between records. The Moving profile settings above may explain this too, but that isn't confirmed. Test a stop of a few minutes before relying on it.
- **Position updates while parked.** With Static Navigation off, a parked tracker's position may wander slightly, and Santa may shift by a few metres between the two trackers.
- **Bearer tokens.** Traccar's API documentation lists Bearer authentication, which is what the Worker uses. Test it with the `curl` command in step 2.
 
## Privacy
 
- The sleigh's position is only fetched, and only public, during scheduled tour slots.
- Only latitude, longitude and time leave the Worker: no device names, IMEIs or account details.
- The Traccar token is a Cloudflare secret and never reaches the browser.
- Only the websites in `allowedEmbedders` can embed the map.
 
## Built with
 
- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
- [Traccar](https://www.traccar.org/)
- [Leaflet](https://leafletjs.com/) 1.9.4, loaded from unpkg with integrity hashes
- [OpenStreetMap](https://www.openstreetmap.org/copyright) map data and tiles
 
## Licence
 
See [LICENSE](LICENSE).
 