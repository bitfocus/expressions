import { describe, expect, it } from 'vitest'
import { ParseExpression } from '../ExpressionParse.js'
import { ResolveExpression } from '../ExpressionResolve.js'

function run(expr: string, options?: { maxOperations?: number; getVariableValue?: () => any }): any {
	return ResolveExpression(ParseExpression(expr), {
		unknownVariableValue: '$NA',
		getVariableValue: () => undefined,
		parseVariables: null,
		...options,
	})
}

describe('in operator', () => {
	it('checks for an object key', () => {
		expect(run('"a" in { a: 1 }')).toBe(true)
		expect(run('"b" in { a: 1 }')).toBe(false)
		expect(run('let k = "a"; k in { a: 1 }')).toBe(true)
	})

	it('distinguishes a key set to undefined from a missing or deleted one', () => {
		expect(run('let o = { a: undefined }; "a" in o')).toBe(true)
		expect(run('let o = { a: 1 }; delete o.a; "a" in o')).toBe(false)
	})

	it('coerces the key to a string', () => {
		expect(run('1 in { 1: "x" }')).toBe(true)
	})

	it('checks array indices', () => {
		expect(run('0 in [5]')).toBe(true)
		expect(run('"0" in [5]')).toBe(true)
		expect(run('1 in [5]')).toBe(false)
	})

	it('does not see inherited or built-in members', () => {
		expect(run('"length" in [1, 2]')).toBe(false)
		expect(run('"toString" in {}')).toBe(false)
		expect(run('"constructor" in {}')).toBe(false)
		expect(run('"__proto__" in {}')).toBe(false)
		expect(run('"__proto__" in jsonparse(\'{"__proto__": 1}\')')).toBe(false)
	})

	it('is false for non-objects', () => {
		expect(run('"a" in null')).toBe(false)
		expect(run('"a" in undefined')).toBe(false)
		expect(run('"0" in "abc"')).toBe(false)
		expect(run('"a" in 5')).toBe(false)
		expect(run('"a" in (() => 1)')).toBe(false)
	})

	it('does not charge for walking the object', () => {
		// Copying the 10k element variable in costs ~100 operations once; if each `in` walked it as a
		// coercion would, the 50 checks would cost ~5000 more and exceed the budget
		const big = new Array(10_000).fill(1)
		expect(
			run('let a = $(my:big); let n = 0; while (n < 50) { 0 in a; n++ }; n', {
				maxOperations: 1000,
				getVariableValue: () => big,
			})
		).toBe(50)
	})
})
