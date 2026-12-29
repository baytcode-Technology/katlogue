# RevenueCat + Apple IAP setup (AiShopy Silver / Gold)

## Product IDs (must match code)
- Silver subscription product: `aishopy_silver_monthly`
- Gold subscription product: `aishopy_gold_monthly`
- Silver entitlement: `silver`
- Gold entitlement: `gold`
- Legacy product `aishopy_business_monthly` and entitlement `business` still map to Gold until those Apple subscriptions end.

## 1. App Store Connect
1. Apps → AiShopy → Monetization → Subscriptions
2. Create a subscription group (e.g. `aishopy_plans`)
3. Add auto-renewable subscriptions:
   - `aishopy_silver_monthly` (1 month)
   - `aishopy_gold_monthly` (1 month)
4. Set App Store price tiers close to Silver ₹699 / $14 and Gold ₹1499 / $30.
5. On Gold only, set the introductory offer to a 5-day free trial, then the monthly price. Remove any paid first-month intro (₹99 / $1).
6. Keep the old `aishopy_business_monthly` product available for current Business subscribers. Do not offer it as a new purchase.
7. Submit the new subscriptions with the next app version for review

## 2. RevenueCat
1. Create project → add iOS app with bundle id `com.aishopy.app`
2. Upload App Store Connect API key / shared secret as RevenueCat requires
3. Import `aishopy_silver_monthly` → attach to entitlement `silver`
4. Import `aishopy_gold_monthly` → attach to entitlement `gold`
5. Keep `aishopy_business_monthly` attached to entitlement `business` for existing subscribers. The backend treats `business` as Gold.
6. Create an Offering (Current) that includes the Silver and Gold monthly packages
7. Copy **Public iOS API key** into EAS (do not leave empty in eas.json):
   ```bash
   eas env:create --name EXPO_PUBLIC_REVENUECAT_IOS_API_KEY --value appl_xxx --environment production --visibility plaintext
   ```
   Also set for preview/development if you use those profiles.
8. Copy **Secret API key** into backend `REVENUECAT_SECRET_API_KEY`
9. Webhooks → Add:
   - URL: `https://api.aishopy.io/api/subscriptions/revenuecat/webhook`
   - Authorization header: e.g. `Bearer rc_wh_your_secret`
   - Set the same value as backend `REVENUECAT_WEBHOOK_AUTH`

## 3. Database
Apply migration `054_revenuecat_webhook_events.sql` on Supabase if it is not already applied.
Apply migration `075_silver_gold_plans.sql` before enabling Silver / Gold checkout.

## 4. Deploy & test
1. Deploy backend with the new env vars
2. `eas build --platform ios --profile production` then TestFlight
3. Sandbox Apple ID: Subscription → Subscribe to Silver or Gold → confirm the store plan updates
4. Use Restore purchases if needed

## App Review notes (paste when resubmitting)
iOS subscriptions use Apple In-App Purchase via RevenueCat for Silver and Gold. New stores can start a 5-day Gold introductory trial, then the monthly Gold price (about ₹1499 in India, $30 elsewhere). Silver is about ₹699 in India and $14 elsewhere. Razorpay checkout is Android and web only. The Enterprise “Let’s Talk” external contact CTA has been removed.
