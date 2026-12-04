import { UNLIMITED_CONTEXT } from '../Budget.js'
import {
	buildBlinkFunction,
	buildOscillateFunction,
	createExpressionFunctions,
	type BuiltinFunction,
} from '../ExpressionFunctions.js'

type PlainFunction = (...args: any[]) => any

// Cached so a builtin keeps its identity (tests check that aliases and shared functions are the same)
const bound = new WeakMap<BuiltinFunction, PlainFunction>()

/** Builtins with an unlimited context bound, so tests can call them with just the expression's arguments. */
function bindContext(fns: Record<string, BuiltinFunction>): Record<string, PlainFunction> {
	return Object.fromEntries(
		Object.entries(fns).map(([name, fn]) => {
			let plain = bound.get(fn)
			if (!plain) {
				plain = (...args: any[]) => fn(UNLIMITED_CONTEXT, ...args)
				bound.set(fn, plain)
			}
			return [name, plain]
		})
	)
}

export const createTestFunctions = (
	...args: Parameters<typeof createExpressionFunctions>
): Record<string, PlainFunction> => bindContext(createExpressionFunctions(...args))

export const buildTestBlinkFunction = (...args: Parameters<typeof buildBlinkFunction>): PlainFunction =>
	bindContext({ blink: buildBlinkFunction(...args) }).blink

export const buildTestOscillateFunction = (...args: Parameters<typeof buildOscillateFunction>): PlainFunction =>
	bindContext({ oscillate: buildOscillateFunction(...args) }).oscillate
