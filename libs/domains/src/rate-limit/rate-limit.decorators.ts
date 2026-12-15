import { SetMetadata } from '@nestjs/common'

import { RateLimitTypes } from './rate-limit.types'

export const RATE_LIMIT_BUDGET_KEY = 'rateLimitBudget'

/** Counts the endpoint against its own budget instead of the default one. */
export const RateLimitBudget = (budget: RateLimitTypes.Budget) => SetMetadata(RATE_LIMIT_BUDGET_KEY, budget)

export const SKIP_RATE_LIMIT_KEY = 'skipRateLimit'

/** Exempts the endpoint from rate limiting altogether - for probes, which must answer even when
 *  the counter store is slow and must not spend a caller's budget. */
export const SkipRateLimit = () => SetMetadata(SKIP_RATE_LIMIT_KEY, true)
