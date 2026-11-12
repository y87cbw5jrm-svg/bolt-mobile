# BOLT member app

The iPhone and Android app for BOLT members, built with Expo (SDK 58) and Expo Router. It talks to the backend in the repository root.

## Screens

| Screen | What the member does |
| --- | --- |
| Welcome | Reads the promise and the prices, enters their date of birth. Under the pilot's minimum age they're told so. |
| Order your eSIM | Pays the one-time eSIM price on Mollie's payment page, or (under 18) shares the payment link with a parent. Moves on by itself once the payment is in. |
| Install your eSIM | Installs the eSIM: one tap on iPhone (iOS 17.4+), the SM-DP+ address and activation code to copy on this phone, or a QR code to scan from another screen. |
| Home | Sees their speed (1 Mbit/s, 128 kbit/s lifeline, or full speed), data left, messages left today, and any payment notice. Sees sponsored months they can join, or which brand is paying for their current month and until when. |
| Sponsored message | Watches a message full screen. When it ends, the server checks it and adds the data. Joining a sponsored month plays the brand's message the same way; when it ends the month starts. |
| Log in | Logs back in on a new or reset phone with their BOLT number and a texted code, sent to the BOLT SIM or to their recovery number. |
| Account | Sees their BOLT number, adds or changes a recovery number (confirmed with a code), gets a new eSIM after losing their phone (or stops one they didn't ask for), gets a copy of their data, deletes their account. |
| Premium | Starts premium (€20 a month) through the payment page, or, under 18, sends the payment link to a parent. Cancels premium. |

English and Dutch follow the phone's language. Light and dark mode follow the phone's setting.

## Run it

Start the backend first (see the root README), then:

```sh
cd app
npm install
cp .env.example .env    # set EXPO_PUBLIC_API_URL to your computer's LAN address
npx expo start          # scan the QR with Expo Go on your phone
```

Every native module the app uses is included in Expo Go, so no custom build is needed to try it.

With the backend's example campaigns, set `EXPO_PUBLIC_PLACEHOLDER_CREATIVES=1`: their video URLs are placeholders that won't load.

For a browser preview, add the preview's address to the backend's `CORS_ORIGINS`, then `npm run web`.

## Checks

```sh
npm run typecheck
npm test                # API client, eSIM code parsing, dates, Dutch/English copy
npx expo lint
```

## Not done yet

- **Terms and privacy pages** that the welcome screen refers to.
- **Parental consent** for 13 to 15-year-olds, if the minimum age is lowered.
- **AdMob rewarded ads.** The backend already verifies AdMob callbacks; the app needs the AdMob SDK, which requires a development build.
- **Physical SIM** ordering for phones without eSIM.
- **Store builds**: set the iOS bundle identifier and Android package name in `app.json`, then build with EAS.
- The one-tap iPhone eSIM link needs testing on a real iPhone with a real eSIM profile.
