import { describe, expect, it } from 'vitest'
import { ParseExpression } from '../ExpressionParse.js'
import { ResolveExpression } from '../ExpressionResolve.js'

/**
 * Sandbox guarantees for the expression evaluator.
 *
 * A user-authored expression must not be able to:
 *  - reach a prototype (`__proto__`, `constructor`, `prototype`, ...) for read, write, or via an object literal
 *  - pollute the global `Object.prototype`
 *  - reach inherited/built-in members or methods (`toString`, `valueOf`, ...)
 *  - invoke anything other than the explicitly provided builtin functions
 *  - reach host globals (`globalThis`, `process`, `require`, `Function`, ...)
 */

const getVar = (variableId: string): any => {
	// A variable whose value is hostile JSON containing a `__proto__` own key
	if (variableId === 'evil:obj') return JSON.parse('{"__proto__": {"polluted": true}, "a": 1}')
	return undefined
}

function evaluate(expr: string): unknown {
	return ResolveExpression(ParseExpression(expr), {
		unknownVariableValue: '$NA',
		getVariableValue: getVar,
		parseVariables: null,
	})
}

function evalResult(expr: string): { ok: true; value: unknown } | { ok: false; error: string } {
	try {
		return { ok: true, value: evaluate(expr) }
	} catch (e) {
		return { ok: false, error: (e as Error).message }
	}
}

describe('expression sandbox', () => {
	describe('prototype access is blocked', () => {
		const blocked = [
			'a = {}; a.constructor',
			"a = {}; a['constructor']",
			'[].constructor',
			"''.constructor",
			'(5).constructor',
			'PI.constructor',
			'a = {}; a.__proto__',
			"a = {}; a['__proto__']",
			'$(evil:obj).__proto__',
			'a = {}; a.prototype',
			'a = {}; a.__defineGetter__',
		]
		for (const expr of blocked) {
			it(`throws for: ${JSON.stringify(expr)}`, () => {
				expect(evalResult(expr).ok).toBe(false)
			})
		}
	})

	describe('prototype write/assignment is blocked', () => {
		const blocked = [
			'a = {}; a.__proto__ = {x: 1}',
			"a = {}; a['__proto__'] = {x: 1}",
			'a = {}; a.constructor = 1',
			'a = {}; ++a.__proto__',
		]
		for (const expr of blocked) {
			it(`throws for: ${JSON.stringify(expr)}`, () => {
				expect(evalResult(expr).ok).toBe(false)
			})
		}
	})

	describe('object literals cannot set a prototype', () => {
		const blocked = ['{__proto__: {x: 1}}', "{['__proto__']: {x: 1}}", '{constructor: 1}', '{__proto__: {x: 1}}.x']
		for (const expr of blocked) {
			it(`throws for: ${JSON.stringify(expr)}`, () => {
				expect(evalResult(expr).ok).toBe(false)
			})
		}
	})

	it('does not pollute the global Object.prototype', () => {
		// Try a range of pollution attempts; none should affect a fresh object
		evalResult('{__proto__: {polluted: 1}}')
		evalResult('a = {}; a.__proto__ = {polluted: 1}')
		evalResult('{...$(evil:obj)}')
		evalResult("a = {}; a['__proto__'] = {polluted: 1}")
		expect(({} as Record<string, unknown>).polluted).toBeUndefined()
	})

	describe('inherited members are not readable', () => {
		it('returns undefined for built-in methods', () => {
			expect(evaluate('a = {}; a.toString')).toBeUndefined()
			expect(evaluate('a = {}; a.valueOf')).toBeUndefined()
			expect(evaluate('a = {}; a.hasOwnProperty')).toBeUndefined()
			expect(evaluate('[1,2,3].map')).toBeUndefined()
			expect(evaluate('[1,2,3].length')).toBeUndefined()
		})
	})

	describe('object spread cannot smuggle a prototype', () => {
		it('drops a hostile __proto__ key and keeps real data', () => {
			expect(evaluate('{...$(evil:obj)}')).toEqual({ a: 1 })
		})
	})

	describe('only provided builtins are callable', () => {
		const blocked = [
			'constructor()',
			'constructor(5)',
			'toString()',
			'valueOf()',
			'hasOwnProperty("x")',
			'__defineGetter__("x", 1)',
			'isPrototypeOf({})',
			'propertyIsEnumerable("x")',
		]
		for (const expr of blocked) {
			it(`rejects inherited method call: ${JSON.stringify(expr)}`, () => {
				const result = evalResult(expr)
				expect(result.ok).toBe(false)
				if (!result.ok) expect(result.error).toMatch(/Unsupported function/)
			})
		}

		it('a real builtin still works', () => {
			expect(evaluate('round(1.4)')).toBe(1)
		})
	})

	describe('host globals are not reachable', () => {
		it('global identifiers resolve to undefined (and are not callable)', () => {
			for (const name of ['globalThis', 'process', 'require', 'Function', 'eval', 'global', 'Object', 'Array']) {
				expect(evaluate(name)).toBeUndefined()
				expect(evalResult(`${name}('x')`).ok).toBe(false)
			}
		})
	})

	describe('arrays only allow integer-index access (read and write)', () => {
		it('blocks reads of non-index array properties', () => {
			expect(evaluate('[1, 2, 3].length')).toBeUndefined()
			expect(evaluate("[1, 2, 3]['foo']")).toBeUndefined()
		})

		it('blocks writes to non-index array properties', () => {
			expect(evalResult('a = [1, 2, 3]; a.length = 0; a').ok).toBe(false)
			expect(evalResult("a = [1, 2, 3]; a['length'] = 0").ok).toBe(false)
			expect(evalResult('a = [1, 2, 3]; a.foo = 9').ok).toBe(false)
			expect(evalResult('a = [1, 2, 3]; a[-1] = 9').ok).toBe(false)
			expect(evalResult('a = [1, 2, 3]; a[1.5] = 9').ok).toBe(false)
			expect(evalResult('a = [1, 2, 3]; ++a.length').ok).toBe(false)
		})

		it('still allows integer index writes (incl. appending)', () => {
			expect(evaluate('a = [1, 2, 3]; a[1] = 9; a')).toEqual([1, 9, 3])
			expect(evaluate('a = [1, 2, 3]; a[3] = 9; a')).toEqual([1, 2, 3, 9])
			expect(evaluate('a = [1, 2, 3]; ++a[0]; a[0]')).toBe(2)
		})

		it('blocks index writes that would leave gaps (huge sparse arrays)', () => {
			expect(() => evaluate('a = [1, 2, 3]; a[5] = 9')).toThrow(/beyond the end/)
			expect(() => evaluate('a = []; a[4294967294] = 1')).toThrow(/beyond the end/)
			expect(() => evaluate('a = []; a[10]++')).toThrow(/beyond the end/)
		})

		describe('a computed key is coerced to a string once, so a shifting toString cannot bypass the guards', () => {
			// `toString` returns 'x' for its first `at - 1` calls and `name` after that. The counter is declared
			// outside the closure, so it persists between calls.
			const shifting = (name: string, at: number) => `() => { n = n + 1; return n < ${at} ? 'x' : '${name}' }`

			it.each([2, 3, 4])('object key shifting on call %i cannot read constructor', (at) => {
				const v = evaluate(`let n = 0; let o = { x: 1 }; o[{ toString: ${shifting('constructor', at)} }]`)
				expect(v === 1 || v === undefined).toBe(true)
			})

			it.each([2, 3, 4])('closure key shifting on call %i cannot read constructor', (at) => {
				const v = evaluate(
					`let n = 0; let o = { x: 1 }; let f = () => 0; f.toString = ${shifting('constructor', at)}; o[f]`
				)
				expect(v === 1 || v === undefined).toBe(true)
			})

			it.each([2, 3, 4])('object literal key shifting on call %i cannot set __proto__', (at) => {
				const result = evaluate(
					`let n = 0; let k = { toString: ${shifting('__proto__', at)} }; ({ [k]: { injected: 1 } })`
				)
				expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
			})

			it.each([2, 3, 4])('array index shifting on call %i cannot leave a gap', (at) => {
				const result = evaluate(
					`let n = 0; let a = [1]; let k = { toString: () => { n = n + 1; return n < ${at} ? '0' : '4294967294' } }; a[k] = 9; a`
				)
				expect(result).toEqual([9])
			})

			it('a key that is always banned is rejected', () => {
				expect(() => evaluate('o = { x: 1 }; k = { toString: () => "constructor" }; o[k]')).toThrow(/not allowed/)
			})
		})

		it('object property writes are unaffected (objects are key/value maps)', () => {
			expect(evaluate('a = {}; a.foo = 1; a.foo')).toBe(1)
			expect(evaluate("a = {}; a['x'] = 2; a")).toEqual({ x: 2 })
		})
	})

	describe('variable values are isolated (cloned per read)', () => {
		it('mutating a value read from a variable does not affect the source', () => {
			const source = [1, 2, 3]
			const getValue = (variableId: string): any => (variableId === 'my:arr' ? source : undefined)
			const result = ResolveExpression(ParseExpression('a = $(my:arr); a[0] = 99; a'), {
				unknownVariableValue: '$NA',
				getVariableValue: getValue,
				parseVariables: null,
			})
			expect(result).toEqual([99, 2, 3])
			expect(source).toEqual([1, 2, 3])
		})

		it('mutating a value read via getVariable() does not affect the source', () => {
			const source = { x: 1 }
			const getValue = (variableId: string, name?: string): any =>
				variableId === 'my' && name === 'obj' ? source : undefined
			const result = ResolveExpression(ParseExpression("v = getVariable('my', 'obj'); v.x = 99; v"), {
				unknownVariableValue: '$NA',
				getVariableValue: getValue,
				parseVariables: null,
			})
			expect(result).toEqual({ x: 99 })
			expect(source).toEqual({ x: 1 })
		})
	})
})
