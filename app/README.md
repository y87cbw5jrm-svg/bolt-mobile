# BOLT member app

The iPhone and Android app for BOLT members, built with Expo (SDK 58) and Expo Router. It talks to the backend in the repository root.

## Screens

| Screen | What the member does |
| --- | --- |
| Welcome | Reads the promise and the prices, enters their date of birth. Under the pilot's minimum age they're told so. |
| Order your eSIM | Pays the one-time eSIM price on Mollie's payment page. Under 16, shares a link with a parent instead, who agrees and pays on their own phone. Moves on by itself once the payment is in. |
| Install your eSIM | Installs the eSIM: one tap on iPhone (iOS 17.4+), the SM-DP+ address and activation code to copy on this phone, or a QR code to scan from another screen. |
| Home | Sees their speed (full speed with premium, 1 Mbit/s, or the 32 kbit/s floor), data left, what they earned today, messages left today, and any payment notice. Sees polls they can answer, sponsored weeks they can join (or which brand is paying for their current week and until when), and a way in to surveys. |
| Poll | Answers a brand's few questions and BOLT's check question. The screen says what's still needed before the answers can be sent. |
| Surveys | Reads who runs surveys and what those companies see, then opens the survey company they choose (only the ones their age allows). Back from a survey, the screen says how much data was added once the company has reported it. Turns surveys off here too. |
| Sponsored message | Watches a message full screen (BOLT's own sponsors), or, for members who turned on ads from Google in Account, an AdMob rewarded ad when there's none. When it ends, the server checks it and adds the data. Joining a sponsored week plays the brand's message the same way; when it ends the week starts. |
| Log in | Logs back in on a new or reset phone with their passkey (Face ID, fingerprint or PIN) or the recovery code they saved at sign-up. No texts. |
| Account | Adds a passkey, gets a new recovery code, turns on notifications, gets a new eSIM after losing their phone (or stops one they didn't ask for), gets a copy of their data, deletes their account. |
| Premium | Starts premium (€20 a month) through the payment page, or, under 18, sends the payment link to a parent. Cancels premium. |

English or Dutch follows the phone's language until the member picks one: on the welcome screen (a link at the top) or under Account (Same as phone, English, Nederlands). The choice stays on the phone, and notifications follow it. Light and dark mode follow the phone's setting.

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

## Phone builds

Passkeys, notifications and AdMob use native code, so they need a development build (`npx expo run:ios` / `run:android`, or EAS Build), not Expo Go. Before a real build:

- **App ids**: `nl.boltmobile.app` on both. It can still change until the first upload to Google Play or the App Store; after that it's fixed for good.
- **Passkeys**: set `ios.associatedDomains` to `webcredentials:<your domain>`, and on the backend `PASSKEY_RP_ID`, `IOS_APP_IDS` and `ANDROID_PACKAGE` / `ANDROID_CERT_SHA256` so it serves the matching `/.well-known` files.
- **Notifications**: link the app to an EAS project (`extra.eas.projectId`) and set `PUSH=expo` on the backend.
- **AdMob**: replace the app ids in the `react-native-google-mobile-ads` plugin (Google's test ids now) with your own, and set `EXPO_PUBLIC_ADMOB_REWARDED_IOS` / `EXPO_PUBLIC_ADMOB_REWARDED_ANDROID` to your rewarded ad units. Development builds use Google's test ad. In AdMob, turn on server-side verification with the backend's `/v1/rewards/admob` as callback URL, set an eCPM floor equal to the backend's `ADMOB_FLOOR_ECPM_CENTS`, and add mediation networks (AppLovin, Unity, etc.) there for higher prices. Ads are non-personalised and limited to content rating T. In AdMob's blocking controls, block the gambling and betting category for BOLT's ad units: Dutch rules forbid gambling ads aimed at under-24s, and BOLT can't check which of Google's ads go to whom. 16–17-year-olds get Google's teen treatment (`ageRestrictedTreatment`); anyone under 16, the Dutch age of consent, would get child treatment, which also blocks outside ad vendors. Ads from Google are off until the member turns them on in Account (under 16 only if a parent allowed them on the parent page), and the app only starts Google's SDK when it shows an ad. Before each ad the app gets a one-time ticket from BOLT and gives Google that instead of the member id. On Android, Google's SDK can read the advertising ID; the home screen says so next to the ad button and links to Android's ad settings, where it can be deleted. Google's consent form shows where the law requires it.

### Test builds

`eas.json` has two profiles, both pointing at the test server (`https://bolt-test-ei51.onrender.com`, see the main README) and playing a stand-in for sponsors' videos:

- `test`: an Android APK that anyone can install from a link. `npx eas-cli build --platform android --profile test`.
- `testflight`: an iPhone build for TestFlight. Needs an Apple Developer membership. `npx eas-cli build --platform ios --profile testflight`, then `npx eas-cli submit --platform ios --profile testflight`.

- The web version, for iPhones without TestFlight: **https://bolt-mobile-test.expo.app**, on Expo's free hosting. To publish a new version: `EXPO_PUBLIC_API_URL=https://bolt-test-ei51.onrender.com EXPO_PUBLIC_PLACEHOLDER_CREATIVES=1 npx expo export --platform web`, then `npx eas-cli deploy --prod`. The test server lets it call from the browser (`CORS_ORIGINS` in `render.yaml`).

The eSIM codes on the test server are fake: testers see every screen, poll and survey, but don't get a working line until the network is connected. The eSIM costs €5 there as in the real app, but it's paid on a page marked as a test: no money moves. The bank check of age is a test form too (marked as a test): the tester picks the date of birth the bank would give (for a parent, the parent's: 25 or over passes). In the app the check opens in an in-app browser (a new tab on the web), and the app moves on by itself once the bank has answered. They log in again with their recovery code; passkeys need the real domain first.

The web preview logs in with the browser's passkeys, gets no notifications, and plays only BOLT's own sponsored messages.

**Videos only on Wi-Fi.** A sponsored video can take more data to watch than it earns (an ad-network ad earns about 2 MB and is often bigger than that), so videos play only on Wi-Fi: ad-network ads, BOLT's own messages and the message that starts a sponsored week. On mobile data the home screen says so and offers polls, which take a few kilobytes; sponsored-week offers aren't even fetched. A message screen opened off Wi-Fi waits for Wi-Fi, and a video stops if the phone leaves Wi-Fi (it starts again from the beginning once it's back). The connection type comes from `expo-network` (`src/lib/connection.ts`); a VPN or an unknown connection counts as mobile data.

**When things go wrong.** The app keeps the last numbers the server sent on the phone (in the keychain, with the login), so the home screen fills in the moment the app opens, also on a slow line or with no connection; a notice then says the numbers are the last ones received. A request that gets no answer in 25 seconds ends as "offline" instead of a spinner that never stops. If the server no longer accepts this phone's login (the member logged in on another phone, or the account was deleted, also by a parent withdrawing consent), the app signs out here too and says why on the welcome and login screens.

**Low-data mode.** When a member's data is used up the line runs at 32 kbit/s. Off Wi-Fi the app then fetches as little as it can: quick polls only, and poll answers come back in brief.

## Not done yet

- **Terms and privacy pages** that the welcome screen refers to. They have to be written with a privacy lawyer; the app has no link to them yet.
- **Physical SIM** ordering for phones without eSIM.
- The one-tap iPhone eSIM link needs testing on a real iPhone with a real eSIM profile.
