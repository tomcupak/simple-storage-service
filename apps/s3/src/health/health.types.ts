import { ReplicationTypes } from '@storage/domains/replication'

export namespace HealthTypes {
	export enum Status {
		ok = 'ok',
		failing = 'failing',
		/** Reachable but not writable: a standby, or a primary that was just demoted. */
		readOnly = 'readOnly',
	}

	export interface LivenessResult {
		status: Status
	}

	export interface ReadinessResult {
		status: Status
		database: Status
		storage: Status
		/** `disabled` when replication is off (a single node is always ready to lead). */
		role: ReplicationTypes.Role
	}

	export interface LeaderResult {
		role: ReplicationTypes.Role
		/** The leader is handing over: it already answers as not leading. */
		draining: boolean
	}

	export interface LeaderCheck {
		/** Decides the status code; the body is for a human. */
		leading: boolean
		body: LeaderResult
	}

	/** Health lives under paths no bucket could ever claim: a leading underscore is outside the
	 *  S3 bucket naming rules, so `/_health` can never shadow a real `/:bucket` route. */
	export const LIVENESS_PATH = '_health'
	export const READINESS_PATH = '_ready'
	/** 200 on the node that serves traffic (replication off counts), 503 on any other: what a load
	 *  balancer outside Kubernetes health-checks to find the leader. */
	export const LEADER_PATH = '_leader'
}
