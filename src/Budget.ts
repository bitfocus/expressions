/**
 * Passed as the first argument to every builtin. Lets a builtin charge the evaluation's operation budget
 * for the work it does, in "elements" (see ELEMENTS_PER_OPERATION in ExpressionResolve).
 */
export interface ExpressionContext {
	/** Charge `count` elements of work. Throws once the evaluation's budget is exceeded. */
	charge(count: number): void
}

/** A context with no limit, for calling builtins outside an evaluation (e.g. in tests). */
export const UNLIMITED_CONTEXT: ExpressionContext = { charge: () => {} }

/**
 * Charge for converting `value` to a string or number. Only arrays cost anything: `String(array)` joins
 * nested arrays recursively (exponential for `a = [a, a]`), while an object is just `[object Object]`.
 * Iterative (explicit stack) so a deeply nested value exhausts the budget, not the native call stack.
 */
export function chargeCoercion(ctx: ExpressionContext, value: unknown): void {
	if (!Array.isArray(value)) return
	const stack: unknown[][] = [value]
	while (stack.length > 0) {
		const arr = stack.pop() as unknown[]
		ctx.charge(arr.length)
		for (const item of arr) {
			if (Array.isArray(item)) stack.push(item)
		}
	}
}

/**
 * Charge for walking every nested array element and object value of `value`, as a full traversal
 * (jsonstringify, jsonpath, serialising the result) would. Shared subtrees are charged each time they are
 * reached, and a cycle runs out of budget. Returns true if `target` is found inside. Iterative (explicit
 * stack) so a deeply nested value exhausts the budget, not the native call stack.
 */
export function chargeWalk(ctx: ExpressionContext, value: unknown, target?: object): boolean {
	if (value === null || typeof value !== 'object') return false
	const stack: object[] = [value]
	while (stack.length > 0) {
		const node = stack.pop() as any
		if (node === target) return true
		const children: unknown[] = Array.isArray(node) ? node : Object.values(node)
		ctx.charge(children.length)
		for (const child of children) {
			if (child !== null && typeof child === 'object') stack.push(child)
		}
	}
	return false
}
