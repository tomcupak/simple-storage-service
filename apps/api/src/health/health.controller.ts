import { Controller, Get, HttpStatus, Res } from '@nestjs/common'
import { ApiExcludeController } from '@nestjs/swagger'
import { PublicEp } from '@storage/domains/auth'
import { SkipRateLimit } from '@storage/domains/rate-limit'
import { Response } from 'express'

import { HealthService } from './health.service'
import { HealthTypes } from './health.types'

/** Probes for an orchestrator: public (no token), not audited, not rate limited, and reachable
 *  without the `/v1` prefix. An orchestrator reads the status code; the body is for a human. */
@ApiExcludeController()
@Controller()
export class HealthController {
	constructor(
		private readonly healthService: HealthService,
	) {}

	@Get(HealthTypes.LIVENESS_PATH)
	@PublicEp()
	@SkipRateLimit()
	live(): HealthTypes.LivenessResult {
		return this.healthService.live()
	}

	@Get(HealthTypes.READINESS_PATH)
	@PublicEp()
	@SkipRateLimit()
	async ready(@Res() res: Response): Promise<void> {
		const result = await this.healthService.ready()

		res
			.status(result.status === HealthTypes.Status.ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
			.json(result)
	}

	@Get(HealthTypes.LEADER_PATH)
	@PublicEp()
	@SkipRateLimit()
	leader(@Res() res: Response): void {
		const { leading, body } = this.healthService.leader()

		res.status(leading ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json(body)
	}
}
