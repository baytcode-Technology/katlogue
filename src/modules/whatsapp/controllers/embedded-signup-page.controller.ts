/** Meta Embedded Signup JS SDK bridge page (FB.login + postMessage). */
import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { env } from '../../../config/env.js'
import {
  ensureEmbeddedSignupSession,
  parseEmbeddedSignupState,
} from '../services/embedded-signup-session.service.js'
import { WHATSAPP_APP_AUTH_REDIRECT_URI } from '../services/embedded-signup.service.js'

function buildEmbeddedSignupBridgeHtml(input: {
  appId: string
  configId: string
  apiVersion: string
  state: string
  apiBaseUrl: string
  appRedirectUri: string
  oauthCallbackUrl: string
  webReturnUrl: string
  oauthLaunchUrl: string
}): string {
  const safe = (value: string) =>
    JSON.stringify(value).replace(/<\//g, '<\\/')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Connect WhatsApp — AiShopy</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 24px; background: #f6f7f8; color: #111; }
    .card { max-width: 420px; margin: 40px auto; padding: 24px; background: #fff; border-radius: 12px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; line-height: 1.5; color: #555; margin: 0 0 16px; }
    .status { font-size: 13px; color: #333; min-height: 20px; margin-bottom: 16px; }
    .error { color: #b00020; }
    button {
      width: 100%; padding: 14px 16px; border: 0; border-radius: 10px;
      background: #1877f2; color: #fff; font-size: 16px; font-weight: 600;
      cursor: pointer;
    }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect WhatsApp Business</h1>
    <p>Tap the button below to open Meta Embedded Signup. If you use an existing WhatsApp Business app number, enter the verification code on your phone when prompted. On the last Meta screen, tap Continue to feature setup so AiShopy can finish the connection.</p>
    <div id="status" class="status">Loading Meta SDK…</div>
    <button id="launch" type="button" disabled>Continue with Meta</button>
    <p style="margin:16px 0 0"><a id="fallback" href="${input.oauthLaunchUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">Meta window did not open? Continue in this browser</a></p>
  </div>
  <script>
    (function () {
      var STATE = ${safe(input.state)};
      var APP_ID = ${safe(input.appId)};
      var CONFIG_ID = ${safe(input.configId)};
      var API_VERSION = ${safe(input.apiVersion)};
      var API_BASE = ${safe(input.apiBaseUrl)};
      var OAUTH_CALLBACK = ${safe(input.oauthCallbackUrl)};
      var APP_REDIRECT = ${safe(input.appRedirectUri)};
      var WEB_RETURN = ${safe(input.webReturnUrl)};
      var OAUTH_LAUNCH = ${safe(input.oauthLaunchUrl)};
      var statusEl = document.getElementById('status');
      var launchBtn = document.getElementById('launch');
      var sdkReady = false;
      var loginStarted = false;
      var esInProgress = false;
      var esFinishReceived = false;
      var authCode = null;
      var completing = false;
      var waitTimer = null;
      var wabaId = null;
      var phoneNumberId = null;
      var finishPosted = null;

      function setStatus(text, isError) {
        statusEl.textContent = text;
        statusEl.className = isError ? 'status error' : 'status';
      }

      function readAssetId(value) {
        if (typeof value === 'number' && isFinite(value)) return String(value);
        if (typeof value === 'string' && value.trim()) return value.trim();
        return null;
      }

      function captureAssets(payload) {
        var data = payload && payload.data && typeof payload.data === 'object' ? payload.data : payload;
        if (!data || typeof data !== 'object') return;
        var waba = readAssetId(data.waba_id) || readAssetId(data.wabaId);
        if (!waba && data.waba_ids && data.waba_ids.length) waba = readAssetId(data.waba_ids[0]);
        var phone = readAssetId(data.phone_number_id) || readAssetId(data.phoneNumberId);
        if (waba) wabaId = waba;
        if (phone) phoneNumberId = phone;
      }

      function parseSignupMessage(raw) {
        if (raw && typeof raw === 'object') return raw;
        if (typeof raw !== 'string') return null;
        return JSON.parse(raw);
      }

      function postEsEvent(payload) {
        return fetch(API_BASE + '/api/whatsapp/embedded-signup/event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: STATE, event: payload })
        }).then(function (res) { return res.json(); }).then(function (body) {
          if (body && body.data) {
            if (body.data.wabaId) wabaId = String(body.data.wabaId);
            if (body.data.phoneNumberId) phoneNumberId = String(body.data.phoneNumberId);
          }
        }).catch(function () { /* best-effort */ });
      }

      function isFacebookOrigin(origin) {
        return typeof origin === 'string'
          && (origin.endsWith('.facebook.com') || origin.endsWith('facebook.com'));
      }

      function isFinishEvent(eventName) {
        return eventName === 'FINISH'
          || eventName === 'FINISH_ONLY_WABA'
          || eventName === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
          || eventName === 'ONBOARDING_COMPLETE';
      }

      function returnQuery(code) {
        var query = 'code=' + encodeURIComponent(code) + '&state=' + encodeURIComponent(STATE);
        if (wabaId) query += '&waba_id=' + encodeURIComponent(wabaId);
        if (phoneNumberId) query += '&phone_number_id=' + encodeURIComponent(phoneNumberId);
        return query;
      }

      function buildDeepLink(code) {
        return APP_REDIRECT + '?' + returnQuery(code);
      }

      function completeWithCode(code) {
        if (completing || !code) return;
        completing = true;
        setStatus('Success — returning to AiShopy…');
        var posted = finishPosted || Promise.resolve();
        var returned = false;
        function goBack() {
          if (returned) return;
          returned = true;
          var target = WEB_RETURN
            ? WEB_RETURN + '?' + returnQuery(code)
            : buildDeepLink(code);
          window.location.replace(target);
        }
        posted.then(goBack);
        setTimeout(goBack, 2500);
      }

      function stopWaiting() {
        if (!waitTimer) return;
        clearInterval(waitTimer);
        waitTimer = null;
      }

      function waitForReturn() {
        if (waitTimer || completing) return;
        var attempts = 0;
        waitTimer = setInterval(function () {
          attempts++;
          if (authCode && (wabaId || attempts >= 40)) {
            stopWaiting();
            completeWithCode(authCode);
          } else if (!authCode && attempts >= 120) {
            stopWaiting();
            loginStarted = false;
            launchBtn.disabled = false;
            setStatus('Meta signup finished but no code yet. Tap Continue with Meta once more.', true);
          }
        }, 500);
      }

      window.addEventListener('message', function (event) {
        if (!isFacebookOrigin(event.origin)) return;

        try {
          var data = parseSignupMessage(event.data);
          if (data && data.type === 'WA_EMBEDDED_SIGNUP') {
            esInProgress = true;
            captureAssets(data);
            setStatus('Signup step: ' + (data.event || 'unknown'));
            if (isFinishEvent(data.event)) {
              esFinishReceived = true;
              finishPosted = postEsEvent(data);
              setStatus('Signup complete — finishing connection…');
              if (authCode && wabaId) completeWithCode(authCode);
              else waitForReturn();
            } else {
              void postEsEvent(data);
              if (data.event === 'CANCEL') {
                loginStarted = false;
                launchBtn.disabled = false;
                setStatus('Signup was cancelled in Meta.', true);
              }
            }
          }
        } catch (e) { /* ignore non-JSON */ }
      });

      function handleLoginResponse(response) {
        if (response.authResponse && response.authResponse.code) {
          authCode = response.authResponse.code;
          if (esFinishReceived && wabaId) completeWithCode(authCode);
          else waitForReturn();
          return;
        }

        if (esFinishReceived) {
          waitForReturn();
          return;
        }

        if (loginStarted || esInProgress) {
          loginStarted = false;
          launchBtn.disabled = false;
          setStatus('On the last Meta screen tap Continue to feature setup. Closing that window with the X does not connect AiShopy.', true);
          return;
        }

        if (response.status === 'not_authorized') {
          loginStarted = false;
          launchBtn.disabled = false;
          setStatus('Authorization was not granted.', true);
          return;
        }

        loginStarted = false;
        launchBtn.disabled = false;
        setStatus('Signup was cancelled. Tap Continue with Meta to try again.', true);
      }

      function startEmbeddedSignup() {
        if (!window.FB || loginStarted) return;
        loginStarted = true;
        esInProgress = true;
        esFinishReceived = false;
        authCode = null;
        completing = false;
        stopWaiting();
        wabaId = null;
        phoneNumberId = null;
        finishPosted = null;
        launchBtn.disabled = true;
        setStatus('Opening Meta Embedded Signup…');

        window.FB.login(handleLoginResponse, {
          config_id: CONFIG_ID,
          response_type: 'code',
          override_default_response_type: true,
          redirect_uri: OAUTH_CALLBACK,
          fallback_redirect_uri: OAUTH_CALLBACK,
          state: STATE,
          extras: {
            setup: {},
            version: 'v4',
            featureType: 'whatsapp_business_app_onboarding',
            sessionInfoVersion: '3'
          }
        });
      }

      launchBtn.addEventListener('click', function () {
        if (!window.FB) {
          window.location.replace(OAUTH_LAUNCH);
          return;
        }
        startEmbeddedSignup();
      });

      window.fbAsyncInit = function () {
        window.FB.init({
          appId: APP_ID,
          cookie: true,
          xfbml: true,
          autoLogAppEvents: true,
          version: API_VERSION
        });
        sdkReady = true;
        launchBtn.disabled = false;
        setStatus('Tap Continue with Meta to start signup.');
      };

      (function loadSdk(d, s, id) {
        var js, fjs = d.getElementsByTagName(s)[0];
        if (d.getElementById(id)) return;
        js = d.createElement(s);
        js.id = id;
        js.src = 'https://connect.facebook.net/en_US/sdk.js';
        js.async = true;
        js.defer = true;
        js.crossOrigin = 'anonymous';
        js.onerror = function () {
          setStatus('Could not load Meta SDK. Add api.aishopy.io to Meta App Domains and Allowed Domains for JavaScript SDK.', true);
        };
        fjs.parentNode.insertBefore(js, fjs);
      })(document, 'script', 'facebook-jssdk');

      setTimeout(function () {
        if (!sdkReady) {
          setStatus('Meta SDK is slow or blocked. Check App Domains in Meta dashboard, then reload this page.', true);
        }
      }, 15000);
    })();
  </script>
</body>
</html>`
}

/** Serves Meta Embedded Signup JS SDK bridge (FB.login + WA_EMBEDDED_SIGNUP postMessage). */
export const embeddedSignupPage = asyncHandler(async (req: Request, res: Response) => {
  const state = String(req.query.state ?? '').trim()
  if (!state) {
    throw new AppError(400, 'state query parameter is required', 'ES_STATE_REQUIRED')
  }

  const parsed = parseEmbeddedSignupState(state)
  if (!parsed) {
    throw new AppError(400, 'Invalid embedded signup state', 'ES_INVALID_STATE')
  }

  if (!env.META.APP_ID || !env.META.EMBEDDED_SIGNUP_CONFIG_ID) {
    throw new AppError(
      503,
      'Meta Embedded Signup is not configured on this server',
      'META_ES_NOT_CONFIGURED'
    )
  }

  ensureEmbeddedSignupSession(state, parsed.storeId, parsed.nonce)

  const apiBaseUrl =
    env.API_PUBLIC_URL?.replace(/\/$/, '') ??
    `${req.protocol}://${req.get('host') ?? 'localhost'}`

  const oauthCallbackUrl =
    env.META.OAUTH_REDIRECT_URI?.replace(/\/$/, '') ??
    `${apiBaseUrl}/api/whatsapp/oauth/callback`

  const webReturnUrl =
    req.query.return === 'web'
      ? `${env.WEB_APP_URL.replace(/\/$/, '')}/whatsapp-oauth`
      : ''

  const oauthLaunchUrl = `${apiBaseUrl}/api/whatsapp/oauth/launch?state=${encodeURIComponent(state)}`

  console.info('[whatsapp][embedded-signup] bridge page served', {
    storeId: parsed.storeId,
    apiBaseUrl,
  })

  res
    .status(200)
    .set('Content-Type', 'text/html; charset=utf-8')
    .set('Cache-Control', 'no-store')
    .set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups')
    .send(
      buildEmbeddedSignupBridgeHtml({
        appId: env.META.APP_ID,
        configId: env.META.EMBEDDED_SIGNUP_CONFIG_ID,
        apiVersion: env.WHATSAPP.API_VERSION,
        state,
        apiBaseUrl,
        appRedirectUri: WHATSAPP_APP_AUTH_REDIRECT_URI,
        oauthCallbackUrl,
        webReturnUrl,
        oauthLaunchUrl,
      })
    )
})
