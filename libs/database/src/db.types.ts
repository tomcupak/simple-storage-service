export namespace DbTypes {
	/** What a health probe learns about the database: `readOnly` is a reachable server that
	 *  cannot take writes - a standby, or a primary that was just demoted - which is as useless
	 *  to this app as an unreachable one, but worth telling apart in a status body. */
	export enum Health {
		ok = 'ok',
		readOnly = 'readOnly',
		failing = 'failing',
	}
}
