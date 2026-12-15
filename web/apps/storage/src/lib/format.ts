const SIZE_UNITS = ['kB', 'MB', 'GB', 'TB', 'PB']

export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`

	let value = bytes / 1024
	let unitIndex = 0
	while (value >= 1024 && unitIndex < SIZE_UNITS.length - 1) {
		value /= 1024
		unitIndex += 1
	}

	return `${value.toFixed(1)} ${SIZE_UNITS[unitIndex]}`
}

export function formatDate(value: string | Date | null | undefined): string {
	if (!value) return '—'

	const date = value instanceof Date ? value : new Date(value)
	return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

/** Last segment of a key, i.e. what the file browser shows as the file's own name. */
export function baseName(key: string): string {
	return key.split('/').filter(Boolean).pop() ?? key
}

/** The folder a key lives in, with its trailing slash (`a/b/c.txt` -> `a/b/`). */
export function parentPrefix(key: string): string {
	const index = key.replace(/\/$/, '').lastIndexOf('/')
	return index === -1 ? '' : key.slice(0, index + 1)
}

/** How long ago something happened, as a short language-neutral amount (`5 s`, `3 min`, `2 h`, `4 d`). */
export function formatAge(value: string | Date | null | undefined, now: number = Date.now()): string {
	if (!value) return '—'

	const time = (value instanceof Date ? value : new Date(value)).getTime()
	if (Number.isNaN(time)) return '—'

	const seconds = Math.max(0, Math.round((now - time) / 1000))
	if (seconds < 60) return `${seconds} s`
	if (seconds < 3600) return `${Math.floor(seconds / 60)} min`
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h`
	return `${Math.floor(seconds / 86_400)} d`
}
