/** Whether `error` says that a file isn't there. */
export function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}
