/** Meta Embedded Signup JS SDK bridge page (FB.login + postMessage). */
import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { env } from '../../../config/env.js'
import {
  ensureEmbeddedSignupSession,
  getEmbeddedSignupSession,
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
  /** Ask for the number first so Meta's webhook can finish the connection without this page. */
  askNumber: boolean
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
    label { display: block; font-size: 14px; font-weight: 600; margin-bottom: 6px; }
    input {
      width: 100%; box-sizing: border-box; padding: 13px 14px; margin-bottom: 6px;
      border: 1px solid #ccc; border-radius: 10px; font-size: 16px;
    }
    .hint { font-size: 13px; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.secondary { margin-top: 10px; background: #111; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect WhatsApp Business</h1>
    <p>Tap Continue with Meta. Keep this AiShopy page open. On the last Meta screen tap Continue to feature setup, then return here if Meta opens WhatsApp Manager.</p>
    <div id="status" class="status">Loading Meta SDK…</div>
    <form id="numberForm" style="display:none">
      <label for="number">WhatsApp Business number</label>
      <input id="number" type="tel" inputmode="tel" autocomplete="tel" placeholder="+91 98765 43210" required />
      <p class="hint">Enter the same number you will connect in Meta, with country code.</p>
      <button id="saveNumber" type="submit">Next</button>
    </form>
    <button id="launch" type="button" disabled>Continue with Meta</button>
    <button id="returnApp" class="secondary" type="button" style="display:none">Return to AiShopy</button>
    <p id="fallbackRow" style="margin:16px 0 0"><a id="fallback" href="${input.oauthLaunchUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">Meta window did not open? Continue in this browser</a></p>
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
      var ASK_NUMBER = ${input.askNumber ? 'true' : 'false'};
      /** Stands in for Meta's code once the server has already connected the store. */
      var SERVER_CONNECTED = 'server-connected';
      var statusEl = document.getElementById('status');
      var numberForm = document.getElementById('numberForm');
      var numberInput = document.getElementById('number');
      var saveNumberBtn = document.getElementById('saveNumber');
      var fallbackRow = document.getElementById('fallbackRow');
      var numberSaved = !ASK_NUMBER;
      var serverTimer = null;
      var serverPollEnds = 0;
      var launchBtn = document.getElementById('launch');
      var returnBtn = document.getElementById('returnApp');
      var sdkReady = false;
      var loginStarted = false;
      var esInProgress = false;
      var esFinishReceived = false;
      var authCode = null;
      var completing = false;
      var waitTimer = null;
      var pollTimer = null;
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

      function readQuery() {
        try {
          return new URLSearchParams(window.location.search);
        } catch (e) {
          return new URLSearchParams();
        }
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
            if (body.data.onboardingComplete) esFinishReceived = true;
          }
        }).catch(function () { /* best-effort */ });
      }

      function pollSession() {
        return fetch(API_BASE + '/api/whatsapp/embedded-signup/session?state=' + encodeURIComponent(STATE))
          .then(function (res) { return res.json(); })
          .then(function (body) {
            if (!body || !body.data) return;
            if (body.data.wabaId) wabaId = String(body.data.wabaId);
            if (body.data.phoneNumberId) phoneNumberId = String(body.data.phoneNumberId);
            if (body.data.onboardingComplete) esFinishReceived = true;
            if (body.data.connected) {
              stopServerPolling();
              stopWaiting();
              authCode = SERVER_CONNECTED;
              completeWithCode(authCode);
            } else if (body.data.connectionError && !completing) {
              loginStarted = false;
              launchBtn.disabled = false;
              setStatus(body.data.connectionError, true);
            }
          }).catch(function () { /* best-effort */ });
      }

      function stopServerPolling() {
        if (serverTimer) clearInterval(serverTimer);
        serverTimer = null;
      }

      /** Meta's webhook can connect the store even when its tab never reports back here. */
      function startServerPolling() {
        if (!ASK_NUMBER) return;
        serverPollEnds = Date.now() + 15 * 60 * 1000;
        if (serverTimer) return;
        serverTimer = setInterval(function () {
          if (Date.now() > serverPollEnds) {
            stopServerPolling();
            setStatus('Meta has not confirmed this number yet. Reopen Connect WhatsApp in AiShopy to check, or try again.', true);
            return;
          }
          if (!completing) void pollSession();
        }, 3000);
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

      function notifyApp(code) {
        var payload = {
          type: 'whatsapp-oauth',
          code: code,
          state: STATE,
          wabaId: wabaId,
          phoneNumberId: phoneNumberId
        };
        try {
          if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
            window.ReactNativeWebView.postMessage(JSON.stringify(payload));
          }
        } catch (e) { /* ignore */ }
        try {
          if (window.opener && window.opener !== window) {
            window.opener.postMessage(payload, '*');
          }
        } catch (e) { /* ignore */ }
      }

      function completeWithCode(code) {
        if (completing || !code) return;
        completing = true;
        returnBtn.style.display = 'block';
        setStatus('Success — returning to AiShopy…');
        var posted = finishPosted || Promise.resolve();
        var returned = false;
        function goBack() {
          if (returned) return;
          returned = true;
          notifyApp(code);
          var target = WEB_RETURN
            ? WEB_RETURN + '?' + returnQuery(code)
            : buildDeepLink(code);
          window.location.replace(target);
        }
        posted.then(goBack);
        setTimeout(goBack, 2500);
      }

      function stopWaiting() {
        if (waitTimer) {
          clearInterval(waitTimer);
          waitTimer = null;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }

      function maybeFinish() {
        if (authCode && (wabaId || esFinishReceived)) {
          completeWithCode(authCode);
          return true;
        }
        return false;
      }

      function waitForReturn() {
        if (waitTimer || completing) return;
        var attempts = 0;
        if (!pollTimer) {
          pollTimer = setInterval(function () { void pollSession().then(maybeFinish); }, 700);
        }
        waitTimer = setInterval(function () {
          attempts++;
          if (maybeFinish()) {
            stopWaiting();
            return;
          }
          if (authCode && attempts >= 40) {
            stopWaiting();
            completeWithCode(authCode);
          } else if (!authCode && attempts >= 120) {
            stopWaiting();
            loginStarted = false;
            launchBtn.disabled = false;
            if (!ASK_NUMBER) {
              setStatus('Meta signup finished but no code yet. Tap Continue with Meta once more.', true);
            }
          }
        }, 500);
      }

      function handleSignupPayload(data) {
        if (!data || data.type !== 'WA_EMBEDDED_SIGNUP') return;
        esInProgress = true;
        captureAssets(data);
        setStatus('Signup step: ' + (data.event || 'unknown'));
        if (isFinishEvent(data.event) || wabaId) {
          esFinishReceived = true;
          finishPosted = postEsEvent(data);
          setStatus('Signup complete — finishing connection…');
          if (!maybeFinish()) waitForReturn();
        } else {
          void postEsEvent(data);
          if (data.event === 'CANCEL') {
            loginStarted = false;
            launchBtn.disabled = false;
            setStatus('Signup was cancelled in Meta.', true);
          }
        }
      }

      window.addEventListener('message', function (event) {
        try {
          var data = parseSignupMessage(event.data);
          if (data && data.type === 'whatsapp-oauth' && data.code) {
            authCode = data.code;
            if (data.wabaId) wabaId = String(data.wabaId);
            if (data.phoneNumberId) phoneNumberId = String(data.phoneNumberId);
            completeWithCode(authCode);
            return;
          }
          if (!isFacebookOrigin(event.origin) && !(data && data.type === 'WA_EMBEDDED_SIGNUP')) return;
          handleSignupPayload(data);
        } catch (e) { /* ignore non-JSON */ }
      });

      function handleLoginResponse(response) {
        if (response.authResponse && response.authResponse.code) {
          authCode = response.authResponse.code;
          if (!maybeFinish()) waitForReturn();
          return;
        }

        if (esFinishReceived) {
          waitForReturn();
          return;
        }

        if (loginStarted || esInProgress) {
          loginStarted = false;
          launchBtn.disabled = false;
          if (ASK_NUMBER) {
            setStatus('Finish all the steps in the Meta tab, then come back here. This page updates by itself.');
          } else {
            setStatus('On the last Meta screen tap Continue to feature setup, then come back to this AiShopy page.', true);
          }
          waitForReturn();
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
        authCode = authCode || null;
        completing = false;
        stopWaiting();
        launchBtn.disabled = true;
        setStatus('Opening Meta Embedded Signup…');
        startServerPolling();

        window.FB.login(handleLoginResponse, {
          config_id: CONFIG_ID,
          response_type: 'code',
          override_default_response_type: true,
          fallback_redirect_uri: OAUTH_CALLBACK,
          state: STATE,
          display: 'popup',
          extras: {
            setup: {},
            version: 'v4',
            featureType: 'whatsapp_business_app_onboarding',
            sessionInfoVersion: '3'
          }
        });
      }

      function showLaunchStep() {
        numberForm.style.display = numberSaved ? 'none' : 'block';
        launchBtn.style.display = numberSaved ? 'block' : 'none';
        fallbackRow.style.display = numberSaved ? 'block' : 'none';
        if (sdkReady) {
          setStatus(numberSaved
            ? 'Tap Continue with Meta to start signup.'
            : 'First enter the number you are connecting.');
        }
      }

      numberForm.addEventListener('submit', function (event) {
        event.preventDefault();
        saveNumberBtn.disabled = true;
        fetch(API_BASE + '/api/whatsapp/embedded-signup/number', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: STATE, number: numberInput.value })
        }).then(function (res) {
          return res.json().then(function (body) {
            if (!res.ok) throw new Error((body && body.error && body.error.message) || 'Could not save the number.');
            numberSaved = true;
            showLaunchStep();
            setStatus('Connecting +' + body.data.number + '. Tap Continue with Meta.');
          });
        }).catch(function (err) {
          setStatus(err.message || 'Could not save the number. Check your internet and try again.', true);
        }).then(function () {
          saveNumberBtn.disabled = false;
        });
      });

      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && serverTimer && !completing) void pollSession();
      });

      showLaunchStep();

      launchBtn.addEventListener('click', function () {
        if (!window.FB) {
          window.location.replace(OAUTH_LAUNCH);
          return;
        }
        startEmbeddedSignup();
      });

      returnBtn.addEventListener('click', function () {
        if (authCode) completeWithCode(authCode);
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
        showLaunchStep();
        var params = readQuery();
        var returnedCode = params.get('code');
        if (returnedCode) {
          authCode = returnedCode;
          numberForm.style.display = 'none';
          setStatus('Meta returned to AiShopy — finishing connection…');
          waitForReturn();
        }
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

  const askNumber = Boolean(
    env.META.SYSTEM_USER_TOKEN && getEmbeddedSignupSession(state)?.trusted
  )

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
        askNumber,
      })
    )
})
