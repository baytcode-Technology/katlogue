import { Router, type Request } from 'express'
import { signIn } from '../controllers/sign-in.controller.js'
import { verifyOtp } from '../controllers/verify-otp.controller.js'
import { googleSignIn } from '../controllers/google-sign-in.controller.js'
import { appleSignIn } from '../controllers/apple-sign-in.controller.js'
import { googleExchangeCode } from '../controllers/google-exchange-code.controller.js'
import { refreshToken } from '../controllers/refresh-token.controller.js'
import { deleteAccount } from '../controllers/delete-account.controller.js'
import { requireAuth } from '../../../shared/middleware/auth.middleware.js'
import { validateBody } from '../../../shared/middleware/validate.middleware.js'
import { rateLimit, visitorAddress } from '../../../shared/middleware/rate-limit.middleware.js'
import {
  appleSignInSchema,
  googleCodeExchangeSchema,
  googleSignInSchema,
  refreshTokenSchema,
  signInSchema,
  verifyOtpSchema,
} from '../validations/auth.validation.js'

const router = Router()

const email = (req: Request) => String(req.body.email).trim().toLowerCase()
const emailAndAddress = (req: Request) => `${email(req)}|${visitorAddress(req) ?? ''}`

const signInLimits = [
  rateLimit({ name: 'sign-in by address', max: 60, minutes: 15, key: visitorAddress }),
  rateLimit({ name: 'sign-in code', max: 6, minutes: 15, key: emailAndAddress }),
  rateLimit({ name: 'sign-in code by email', max: 15, minutes: 60, key: email }),
]
// The limit by email alone is higher, so a stranger's wrong guesses do not lock the owner out.
const verifyLimits = [
  rateLimit({ name: 'sign-in check by address', max: 120, minutes: 15, key: visitorAddress }),
  rateLimit({ name: 'sign-in check', max: 10, minutes: 15, key: emailAndAddress }),
  rateLimit({ name: 'sign-in check by email', max: 60, minutes: 60, key: email }),
]

router.post('/signin', validateBody(signInSchema), ...signInLimits, signIn)
router.post('/verify', validateBody(verifyOtpSchema), ...verifyLimits, verifyOtp)
router.post('/google', validateBody(googleSignInSchema), googleSignIn)
router.post('/apple', validateBody(appleSignInSchema), appleSignIn)
router.post('/google/code', validateBody(googleCodeExchangeSchema), googleExchangeCode)
router.post('/refresh', validateBody(refreshTokenSchema), refreshToken)
router.delete('/account', requireAuth, deleteAccount)

export default router
