import { Platform } from 'react-native';
import mobileAds, {
  AdEventType,
  AdsConsent,
  AgeRestrictedTreatment,
  MaxAdContentRating,
  RewardedAd,
  RewardedAdEventType,
  TestIds,
} from 'react-native-google-mobile-ads';
import type { MemberStatus } from './api';

/**
 * AdMob rewarded ads: the ad network finds the advertisers, so BOLT doesn't have to.
 *
 * - Non-personalised only: AdMob doesn't build a profile from BOLT's members.
 * - Google's age treatment: under-16s as children (under the Dutch age of consent, 16), 16–17-year-olds as teens,
 *   so Google keeps ads the law reserves for adults (alcohol, gambling) from them. Content rating T for everyone.
 * - The data is credited by BOLT's server when Google calls it back (server-side verification,
 *   with the member id as user id), never by the app. The app only shows the ad.
 */
const UNIT = Platform.select({
  ios: process.env.EXPO_PUBLIC_ADMOB_REWARDED_IOS,
  android: process.env.EXPO_PUBLIC_ADMOB_REWARDED_ANDROID,
});

type AdAge = MemberStatus['adAge'];
const TREATMENT: Record<AdAge, AgeRestrictedTreatment> = {
  child: AgeRestrictedTreatment.CHILD,
  teen: AgeRestrictedTreatment.TEEN,
  adult: AgeRestrictedTreatment.UNSPECIFIED,
};


let ready: { adAge: AdAge; done: Promise<boolean> } | null = null;

/** Ask for consent where the law needs it (Google's consent form), then start the SDK. Once per launch and member age. */
function prepare(adAge: AdAge): Promise<boolean> {
  if (ready?.adAge === adAge) return ready.done;
  const done = (async () => {
    try {
      // Under the age of consent a parent decides, so Google doesn't ask the member.
      await AdsConsent.requestInfoUpdate({ tagForUnderAgeOfConsent: adAge === 'child' });
      const info = await AdsConsent.loadAndShowConsentFormIfRequired();
      await mobileAds().setRequestConfiguration({
        maxAdContentRating: MaxAdContentRating.T,
        ageRestrictedTreatment: TREATMENT[adAge],
      });
      await mobileAds().initialize();
      return info.canRequestAds;
    } catch {
      ready = null;
      return false;
    }
  })();
  ready = { adAge, done };
  return done;
}

/** Whether ad-network ads can be shown on this phone at all. */
export function adsAvailable(): boolean {
  return Boolean(UNIT) || __DEV__;
}

export type AdOutcome = 'earned' | 'closed' | 'unavailable';

/**
 * Load and show one rewarded ad. Resolves when it's closed; 'earned' means Google will call BOLT to credit the data.
 * `ticket` is a one-time value from BOLT for this ad only. Google sends it back to BOLT in its callback, so it never
 * gets the member id or anything else that stays the same from one ad to the next.
 */
export async function showRewardedAd(ticket: string, adAge: AdAge): Promise<AdOutcome> {
  const unit = UNIT ?? (__DEV__ ? TestIds.REWARDED : null);
  if (!unit || !(await prepare(adAge))) return 'unavailable';
  const ad = RewardedAd.createForAdRequest(unit, {
    requestNonPersonalizedAdsOnly: true,
    serverSideVerificationOptions: { userId: ticket },
  });
  return new Promise<AdOutcome>((resolve) => {
    let earned = false;
    const done = (outcome: AdOutcome) => {
      ad.removeAllListeners();
      resolve(outcome);
    };
    ad.addAdEventListener(RewardedAdEventType.LOADED, () => {
      ad.show().catch(() => done('unavailable'));
    });
    ad.addAdEventListener(RewardedAdEventType.EARNED_REWARD, () => {
      earned = true;
    });
    ad.addAdEventListener(AdEventType.CLOSED, () => done(earned ? 'earned' : 'closed'));
    ad.addAdEventListener(AdEventType.ERROR, () => done('unavailable'));
    ad.load();
  });
}
