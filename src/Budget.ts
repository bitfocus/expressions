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

/** Charge for reading or copying a string: one element per character. Non-strings are free. */
export function chargeText(ctx: ExpressionContext, value: unknown): void {
	if (typeof value === 'string') ctx.charge(value.length)
}

/**
 * Charge for converting `value` to a string or number: a string by its length, an array by its nested
 * elements and the strings in them (`String(array)` joins nested arrays recursively), an object nothing
 * (it is just `[object Object]`). Iterative, so deep nesting exhausts the budget, not the native stack.
 */
export function chargeCoercion(ctx: ExpressionContext, value: unknown): void {
	if (!Array.isArray(value)) return chargeText(ctx, value)
	const stack: unknown[][] = [value]
	while (stack.length > 0) {
		const arr = stack.pop() as unknown[]
		ctx.charge(arr.length)
		for (const item of arr) {
			if (Array.isArray(item)) stack.push(item)
			else chargeText(ctx, item)
		}
	}
}

/**
 * Charge for walking every nested array element and object value of `value`, as a full traversal
 * (jsonpath, the circular reference check) would. Shared subtrees are charged each time they are reached,
 * and a cycle runs out of budget. Returns true if `target` is found inside.
 */
export function chargeWalk(ctx: ExpressionContext, value: unknown, target?: object): boolean {
	return walk(ctx, value, target, false)
}

/**
 * As `chargeWalk`, plus the length of every string reached, property names included: the cost of cloning
 * or serialising `value`.
 */
export function chargeCopy(ctx: ExpressionContext, value: unknown): void {
	walk(ctx, value, undefined, true)
}

// Iterative (explicit stack) so a deeply nested value exhausts the budget, not the native call stack
function walk(ctx: ExpressionContext, value: unknown, target: object | undefined, text: boolean): boolean {
	if (text) chargeText(ctx, value)
	if (value === null || typeof value !== 'object') return false
	const stack: object[] = [value]
	while (stack.length > 0) {
		const node = stack.pop() as any
		if (node === target) return true
		const children: unknown[] = Array.isArray(node) ? node : Object.values(node)
		ctx.charge(children.length)
		// A copy writes out every property name too, however long
		if (text && !Array.isArray(node)) for (const key of Object.keys(node)) ctx.charge(key.length)
		for (const child of children) {
			if (child !== null && typeof child === 'object') stack.push(child)
			else if (text) chargeText(ctx, child)
		}
	}
	return false
}
